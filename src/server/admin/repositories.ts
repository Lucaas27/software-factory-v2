import { z } from "zod";
import { changeType } from "../../delivery/conventional.ts";
import { selectableDeliveryMode } from "../../delivery/policy.ts";
import { agentChoice } from "../../jobs/model.ts";
import { repositoryChecks, repositoryInput, repositoryPlaybook } from "../../repositories/model.ts";
import { environmentName, environmentValue } from "../../secrets/env.ts";
import { protectedHosts } from "../../secrets/protect.ts";
import { RequestError, readJson } from "../http.ts";
import { assertCanProtect, assertEnabled, deliveryWords, jobProviders, limitFrom, query } from "./request.ts";
import type { AdminAction, Context, Handler, Params } from "./types.ts";

/** Repositories: adding, changing and removing them, and importing their open issues. */
export function repositoryHandlers(context: Context): Handler {
  const { jobs, repositories, repositorySecrets, connections, settings, log, openIssues } = context;
  const { connectionsAllowed, lead, checklist } = context;

  return async (action: AdminAction, request: Request, params: Params): Promise<Response | undefined> => {
    if (action === "listRepositories") {
      const search = query(request, ["limit", "cursor"]);
      const cursor = search.get("cursor");
      const page = repositories.listPage({
        limit: limitFrom(search),
        ...(cursor !== null ? { cursor: z.string().uuid().parse(cursor) } : {}),
      });
      return Response.json(page, { headers: { "cache-control": "no-store" } });
    }

    if (action === "getRepositoryChecklist") {
      const repository = repositories.find(repositoryInput.parse({ ...params, defaultBranch: "main" }));

      // Only an app repository has a setup checklist.
      if (!repository || !checklist?.isApp(repository.id)) {
        throw new RequestError(404, "not_found", "App repository not found");
      }

      const items = await checklist.run(repository);

      return Response.json({ items }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "removeRepository") {
      const repository = repositories.find(repositoryInput.parse({ ...params, defaultBranch: "main" }));

      if (!repository) {
        throw new RequestError(404, "not_found", "Repository not found");
      }

      repositories.remove(repository.id);
      // Adding it again must not bring its connections back without the person choosing them.
      connections?.setForRepository(repository.id, []);
      log({
        action: "repository.removed",
        summary: `Removed ${repository.owner}/${repository.name}`,
        repositoryId: repository.id,
      });

      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    if (action === "listRepositorySecrets" || action === "setRepositorySecret" || action === "removeRepositorySecret") {
      const { secret, ...target } = params;
      const repository = repositories.find(repositoryInput.parse({ ...target, defaultBranch: "main" }));

      if (!repository || !repositorySecrets) {
        throw new RequestError(404, "not_found", "Repository not found");
      }

      const label = `${repository.owner}/${repository.name}`;
      let names: string[];

      if (action === "setRepositorySecret") {
        const body = z
          .object({
            name: environmentName,
            value: environmentValue,
            // Hosts to have the factory keep it, null to give it to the agent, left out to leave that as it was.
            hosts: protectedHosts.nullable().optional(),
            inBody: z.boolean().optional(),
          })
          .strict()
          .parse(await readJson(request, 16_384));
        assertCanProtect(connectionsAllowed, Boolean(body.hosts));
        const protection =
          body.hosts === undefined ? undefined : body.hosts && { hosts: body.hosts, inBody: body.inBody ?? false };
        names = repositorySecrets.set(repository.id, body.name, body.value, protection);
        const kept = protection ? ` (kept by the factory: ${protection.hosts.join(", ")})` : "";
        log({
          action: "repository.secret",
          summary: `Set ${body.name} for ${label}${kept}`,
          repositoryId: repository.id,
        });
      } else if (action === "removeRepositorySecret") {
        const name = environmentName.parse(secret);
        names = repositorySecrets.remove(repository.id, name);
        log({ action: "repository.secret", summary: `Removed ${name} from ${label}`, repositoryId: repository.id });
      } else {
        names = repositorySecrets.names(repository.id);
      }

      return Response.json(
        { names, protections: repositorySecrets.protections(repository.id) },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (action === "putRepository") {
      const body = z
        .object({
          defaultBranch: z.string(),
          // "inherit" follows the global default. Merging is not selectable yet.
          deliveryMode: z.union([z.literal("inherit"), selectableDeliveryMode]).optional(),
          enabled: z.boolean().optional(),
          autoRelease: z.boolean().optional(),
          checks: repositoryChecks.optional(),
          playbook: repositoryPlaybook.optional(),
          // Leaving the agent out keeps the one chosen; null is the one a new job would get.
          lead: z.object({ enabled: z.boolean(), agent: agentChoice.nullable().optional() }).strict().optional(),
        })
        .strict()
        .parse(await readJson(request, 96 * 1_024));
      const input = repositoryInput.parse({ ...params, defaultBranch: body.defaultBranch });
      const existed = repositories.find(input) !== null;
      let repository = repositories.ensure(input);
      const label = `${repository.owner}/${repository.name}`;

      if (!existed) {
        log({
          action: "repository.added",
          summary: `Added ${label} (${repository.defaultBranch})`,
          repositoryId: repository.id,
        });
      }

      if (body.deliveryMode !== undefined) {
        const before = repository.deliveryMode ?? "inherit";
        repository = repositories.setDeliveryMode(
          repository.id,
          body.deliveryMode === "inherit" ? null : body.deliveryMode,
        );

        if (before !== body.deliveryMode) {
          log({
            action: "repository.delivery",
            summary: `Set delivery for ${label} to ${deliveryWords[body.deliveryMode]}`,
            repositoryId: repository.id,
          });
        }
      }

      if (body.enabled !== undefined) {
        const before = repository.enabled;
        repository = repositories.setEnabled(repository.id, body.enabled);

        if (before !== body.enabled) {
          log({
            action: body.enabled ? "repository.enabled" : "repository.hidden",
            summary: `${body.enabled ? "Enabled" : "Hid"} ${label}`,
            repositoryId: repository.id,
          });
        }
      }

      if (body.autoRelease !== undefined) {
        const before = repository.autoRelease;
        repository = repositories.setAutoRelease(repository.id, body.autoRelease);

        if (before !== body.autoRelease) {
          log({
            action: "repository.auto_release",
            summary: `${body.autoRelease ? "Turned on" : "Turned off"} automatic releases for ${label}`,
            repositoryId: repository.id,
          });
        }
      }

      if (body.checks !== undefined) {
        const before = JSON.stringify(repository.checks);
        repository = repositories.setChecks(repository.id, body.checks);

        if (before !== JSON.stringify(repository.checks)) {
          log({
            action: "repository.checks",
            summary: repository.checks.length
              ? `Set ${repository.checks.length} check${repository.checks.length === 1 ? "" : "s"} for ${label}: ` +
                repository.checks.join(", ")
              : `Removed the checks for ${label}`,
            repositoryId: repository.id,
          });
        }
      }

      if (body.playbook !== undefined && body.playbook.trim() !== repository.playbook) {
        repository = repositories.setPlaybook(repository.id, body.playbook);
        log({
          action: "repository.playbook",
          summary: repository.playbook
            ? `Changed the playbook for ${label} (${repository.playbook.length} characters)`
            : `Removed the playbook for ${label}`,
          repositoryId: repository.id,
        });
      }

      // After the delivery mode, which decides whether it may be on.
      if (body.lead !== undefined) {
        if (!lead) {
          throw new RequestError(409, "lead_unavailable", "The lead agent is not available on this server");
        }

        if (body.lead.agent) {
          assertEnabled(settings, body.lead.agent.provider);
        }

        const before = repository.lead;
        lead.setRepository(repository.id, body.lead);
        repository = repositories.get(repository.id)!;

        if (before !== repository.lead) {
          lead.standDown();
          log({
            action: "repository.lead",
            summary: `${repository.lead ? "Turned on" : "Turned off"} the lead agent for ${label}`,
            repositoryId: repository.id,
          });
        }
      }

      return Response.json(
        { repository },
        {
          headers: { "cache-control": "no-store" },
        },
      );
    }

    if (action === "listRepositoryIssues" || action === "importRepositoryIssues") {
      const repository = repositories.find(repositoryInput.parse({ ...params, defaultBranch: "main" }));

      if (!repository) {
        throw new RequestError(404, "not_found", "Repository not found");
      }

      const page = await openIssues(repository);
      const existing = jobs.jobsForIssues(
        repository.id,
        "github",
        page.issues.map((issue) => String(issue.number)),
      );

      if (action === "listRepositoryIssues") {
        return Response.json(
          {
            issues: page.issues.map((issue) => ({
              number: issue.number,
              title: issue.title,
              url: issue.url,
              jobId: existing.get(String(issue.number)) ?? null,
            })),
            truncated: page.truncated,
          },
          { headers: { "cache-control": "no-store" } },
        );
      }

      const body = z
        .object({
          issues: z
            .array(z.number().int().positive().safe())
            .min(1)
            .max(20)
            .refine((numbers) => new Set(numbers).size === numbers.length),
          provider: jobProviders,
          changeType: changeType.optional(),
        })
        .strict()
        .parse(await readJson(request, 8_192));
      assertEnabled(settings, body.provider);
      const open = new Map(page.issues.map((issue) => [issue.number, issue]));
      const missing = body.issues.filter((number) => !open.has(number));

      if (missing.length) {
        throw new RequestError(404, "issue_not_found", `Issue ${missing.join(", ")} is not an open issue`);
      }

      const imported: { issue: number; jobId: string }[] = [];
      const skipped: { issue: number; jobId: string }[] = [];

      for (const number of body.issues) {
        const issue = open.get(number)!;
        const result = jobs.create({
          repositoryId: repository.id,
          title: issue.title.trim().slice(0, 300) || `Issue ${number}`,
          description: `GitHub issue #${number}: ${issue.url}\n\n${issue.body}`.slice(0, 100_000),
          provider: body.provider,
          workerId: null,
          ...(body.changeType ? { changeType: body.changeType } : {}),
          held: true,
          externalIssue: { provider: "github", id: String(number), url: issue.url },
        });

        (result.imported ? imported : skipped).push({ issue: number, jobId: result.job.id });
      }

      if (imported.length) {
        log({
          action: "job.imported",
          summary:
            `Imported ${imported.length} issue${imported.length === 1 ? "" : "s"} from ` +
            `${repository.owner}/${repository.name}: #${imported.map((entry) => entry.issue).join(", #")}`,
          repositoryId: repository.id,
        });
      }

      return Response.json(
        { imported, skipped },
        {
          status: imported.length ? 201 : 200,
          headers: { "cache-control": "no-store" },
        },
      );
    }

    return undefined;
  };
}
