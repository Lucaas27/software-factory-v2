import { z } from "zod";
import { ReleasePublishError } from "../../releases/github.ts";
import { bumpFor, nextVersion, releaseNotes } from "../../releases/plan.ts";
import { NothingToReleaseError, publishRelease } from "../../releases/publish.ts";
import { SourcePathError } from "../../source/browse.ts";
import { personEntry } from "../../storage/decisions.ts";
import { ReleaseConflictError } from "../../storage/releases.ts";
import { RequestError, readJson } from "../http.ts";
import { auditType, limitFrom, query } from "./request.ts";
import type { AdminAction, Context, Handler, Params } from "./types.ts";

/** Reference pages: releases, the source browser, decisions, built-in playbooks and the audit timeline. */
export function referenceHandlers(context: Context): Handler {
  const { repositories, audit, builtInPlaybooks, decisions, source, releases, releasePublisher, log } = context;

  return async (action: AdminAction, request: Request, params: Params): Promise<Response | undefined> => {
    if (action === "getReleases" || action === "publishRelease") {
      if (!releases) {
        throw new RequestError(409, "releases_unavailable", "Releases are not available on this server");
      }

      const repository = repositories.get(z.string().uuid().parse(params.id));

      if (!repository) {
        throw new RequestError(404, "not_found", "Repository not found");
      }

      const last = releases.last(repository.id);

      if (action === "getReleases") {
        const candidates = releases.candidates(repository.id);
        const bump = bumpFor(candidates);
        const version = bump ? nextVersion(last?.version ?? null, bump) : null;

        return Response.json(
          {
            candidates,
            history: releases.history(repository.id),
            next: version ? { version, bump, notes: releaseNotes(version, new Date(), candidates) } : null,
            canPublish: repository.provider === "github" && Boolean(releasePublisher?.()),
          },
          { headers: { "cache-control": "no-store" } },
        );
      }

      const input = z
        .object({ major: z.boolean().optional() })
        .strict()
        .parse(await readJson(request, 1_024));

      if (repository.provider !== "github") {
        throw new RequestError(409, "release_unsupported", "Releases can only be published to GitHub for now.");
      }

      const publisher = releasePublisher?.();

      if (!publisher) {
        throw new RequestError(
          409,
          "release_token_missing",
          "Sign out and sign in with GitHub again to publish releases.",
        );
      }

      try {
        const { release, jobs: count } = await publishRelease({
          releases,
          host: publisher,
          repository,
          major: input.major,
        });
        log({
          action: "release.published",
          summary:
            `Released v${release.version} of ${repository.owner}/${repository.name} with ${count} job` +
            (count === 1 ? "" : "s"),
          repositoryId: repository.id,
        });
        return Response.json({ release }, { status: 201, headers: { "cache-control": "no-store" } });
      } catch (error) {
        if (error instanceof NothingToReleaseError) {
          throw new RequestError(409, "nothing_to_release", error.message);
        }

        if (error instanceof ReleasePublishError) {
          throw new RequestError(502, "release_failed", error.message);
        }

        if (error instanceof ReleaseConflictError) {
          throw new RequestError(409, "release_conflict", error.message);
        }

        throw error;
      }
    }

    if (action === "getSource") {
      const repository = repositories.get(z.string().uuid().parse(params.id));

      if (!repository) {
        throw new RequestError(404, "not_found", "Repository not found");
      }

      const search = query(request, ["branch", "path"]);

      try {
        const view = source
          ? await source.view(repository, { branch: search.get("branch"), path: search.get("path") })
          : { available: false as const, reason: "Browsing source needs the worker on this machine (local mode)." };
        return Response.json(view, { headers: { "cache-control": "no-store" } });
      } catch (error) {
        if (error instanceof SourcePathError) {
          throw new RequestError(404, "source_not_found", error.message);
        }

        throw error;
      }
    }

    if (action === "listDecisions" || action === "createDecision" || action === "archiveDecision") {
      if (!decisions) {
        throw new RequestError(409, "decisions_unavailable", "The Reference page is not available on this server");
      }

      if (action === "listDecisions") {
        const search = query(request, ["repositoryId", "archived"]);
        const repositoryFilter = search.get("repositoryId");
        const archived = search.get("archived");

        if (archived !== null && archived !== "true" && archived !== "false") {
          throw new RequestError(400, "invalid_query", "Invalid query");
        }

        return Response.json(
          {
            decisions: decisions.list({
              ...(repositoryFilter === null ? {} : { repositoryId: z.string().uuid().parse(repositoryFilter) }),
              archived: archived === "true",
            }),
          },
          { headers: { "cache-control": "no-store" } },
        );
      }

      if (action === "createDecision") {
        const input = personEntry.parse(await readJson(request, 32_768));
        const repository = repositories.get(input.repositoryId);

        if (!repository) {
          throw new RequestError(404, "not_found", "Repository not found");
        }

        const entry = decisions.add(input);
        log({
          action: entry.kind === "note" ? "reference.note_added" : "reference.decision_added",
          summary: `${entry.kind === "note" ? "Added a note" : "Recorded a decision"}: ${entry.title}`,
          repositoryId: entry.repositoryId,
        });
        return Response.json({ decision: entry }, { status: 201, headers: { "cache-control": "no-store" } });
      }

      const id = z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).parse(params.id);
      const input = z
        .object({ archived: z.boolean() })
        .strict()
        .parse(await readJson(request, 1_024));
      const entry = decisions.setArchived(id, input.archived);

      if (!entry) {
        throw new RequestError(404, "not_found", "Not found");
      }

      log({
        action: input.archived ? "reference.archived" : "reference.restored",
        summary: `${input.archived ? "Archived" : "Restored"}: ${entry.title}`,
        repositoryId: entry.repositoryId,
        jobId: entry.jobId,
      });
      return Response.json({ decision: entry }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "listPlaybooks") {
      return Response.json(
        { playbooks: builtInPlaybooks ? await builtInPlaybooks() : [] },
        {
          headers: { "cache-control": "no-store" },
        },
      );
    }

    if (action === "listAudit") {
      const search = query(request, ["limit", "before", "repositoryId", "offset", "type", "actor"]);
      const offset = search.get("offset");

      if (offset !== null) {
        if (!/^\d{1,6}$/.test(offset)) {
          throw new RequestError(400, "invalid_query", "Invalid query");
        }

        const repository = search.get("repositoryId");
        const type = search.get("type");
        const actor = search.get("actor");
        const page = audit
          ? audit.page({
              offset: Number(offset),
              limit: limitFrom(search),
              ...(repository !== null ? { repositoryId: z.string().uuid().parse(repository) } : {}),
              ...(type !== null ? { type: auditType.parse(type) } : {}),
              ...(actor !== null ? { actor: z.enum(["you", "worker", "factory"]).parse(actor) } : {}),
            })
          : { entries: [], total: 0 };

        return Response.json(page, { headers: { "cache-control": "no-store" } });
      }

      const before = search.get("before");
      const repositoryFilter = search.get("repositoryId");

      if (before !== null && !/^\d{1,16}$/.test(before)) {
        throw new RequestError(400, "invalid_query", "Invalid query");
      }

      const entries = audit
        ? audit.timeline({
            limit: limitFrom(search),
            ...(before !== null ? { before: Number(before) } : {}),
            ...(repositoryFilter !== null ? { repositoryId: z.string().uuid().parse(repositoryFilter) } : {}),
          })
        : [];

      return Response.json({ entries }, { headers: { "cache-control": "no-store" } });
    }

    return undefined;
  };
}
