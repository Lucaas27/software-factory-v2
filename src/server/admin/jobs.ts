import { z } from "zod";
import { branchName } from "../../delivery/conventional.ts";
import { jobState, manualJobInput, maxDependencies } from "../../jobs/model.ts";
import { reviewReasons } from "../../jobs/review.ts";
import { environmentName, environmentValue, jobEnvironmentInput, maxSecretRequest } from "../../secrets/env.ts";
import { protectedHosts } from "../../secrets/protect.ts";
import { NoOpenQuestionError, SecretsNotConfiguredError } from "../../storage/jobs.ts";
import { RequestError, readJson } from "../http.ts";
import { assertCanProtect, assertEnabled, decodeCursor, limitFrom, query } from "./request.ts";
import type { AdminAction, Context, Handler, Params } from "./types.ts";

/** Jobs: reading, changing, answering, archiving, dependencies, proofs, environment and manual creation. */
export function jobHandlers(context: Context): Handler {
  const { jobs, repositories, repositorySecrets, settings, goals, log } = context;
  const { connectionsAllowed } = context;

  /**
   * The answer the agent is given. Variables a person adds are saved as repository secrets first, so they are in place
   * when the worker sees the answer; the text names them and never holds a value.
   */
  function answerText(
    jobId: string,
    body: {
      answer?: string;
      secrets?: { name: string; value: string; hosts?: string[] | null; inBody?: boolean }[];
    },
  ): string {
    const open = jobs.question(jobId);
    const job = jobs.get(jobId);
    const waiting = jobs.awaitsAnswer(jobId);
    const note = body.answer?.trim() ?? "";

    if (!job || !waiting || !open?.secrets.length) {
      if (body.secrets) {
        throw new NoOpenQuestionError();
      }

      return note;
    }

    const given = body.secrets ?? [];

    if (given.some((entry) => !open.secrets.includes(entry.name))) {
      throw new RequestError(400, "invalid_request", "Only the names the agent asked for can be added here");
    }

    if (given.length && !repositorySecrets) {
      throw new SecretsNotConfiguredError();
    }

    assertCanProtect(
      connectionsAllowed,
      given.some((entry) => entry.hosts),
    );

    for (const { name, value, hosts, inBody } of given) {
      const protection = hosts === undefined ? undefined : hosts && { hosts, inBody: inBody ?? false };
      repositorySecrets!.set(job.repositoryId, name, value, protection);
    }

    const added = given.map((entry) => entry.name);
    const missing = open.secrets.filter((name) => !added.includes(name));

    return [
      added.length && `Added as environment variables: ${added.join(", ")}.`,
      missing.length && `Not added: ${missing.join(", ")}.`,
      note,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  return async (action: AdminAction, request: Request, params: Params): Promise<Response | undefined> => {
    if (action === "listJobs") {
      const search = query(request, ["limit", "cursor", "repositoryId", "archived"]);
      const cursor = search.get("cursor");
      const repositoryFilter = search.get("repositoryId");
      const page = jobs.list({
        limit: limitFrom(search),
        archived: search.get("archived") === "true",
        ...(repositoryFilter !== null ? { repositoryId: z.string().uuid().parse(repositoryFilter) } : {}),
        ...(cursor !== null ? { cursor: decodeCursor(cursor) } : {}),
      });
      const nextCursor = page.nextCursor ? Buffer.from(JSON.stringify(page.nextCursor)).toString("base64url") : null;

      const ids = page.jobs.map((job) => job.id);
      const waiting = jobs.waitsFor(ids);
      const held = jobs.heldIds(ids);
      const conflicts = jobs.conflicting(ids);
      const merging = jobs.awaitingMerge(ids);
      const parked = jobs.parkedIds(ids);
      const withLead = jobs.withLeadIds(ids);
      const updated = jobs.updatedTimes(ids);
      const leadRuns = jobs.leadActivity(ids);
      const listed = page.jobs.map((job) => ({
        ...job,
        updatedAt: updated.get(job.id),
        leadRun: leadRuns.get(job.id),
        ...(conflicts.has(job.id) ? { conflictingPullRequest: conflicts.get(job.id) } : {}),
        ...(merging.has(job.id) ? { mergePending: true } : {}),
        ...(parked.has(job.id) ? { parked: true } : {}),
        ...(withLead.has(job.id) ? { withLead: true } : {}),
        waitsFor: waiting.get(job.id) ?? [],
        held: held.has(job.id),
      }));

      return Response.json({ jobs: listed, nextCursor }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "getJob") {
      const id = z.string().uuid().parse(params.id);
      const job = jobs.get(id);

      if (!job) {
        throw new RequestError(404, "not_found", "Job not found");
      }

      const conflict = jobs.conflicting([id]).get(id);

      return Response.json(
        {
          job: {
            ...job,
            updatedAt: jobs.updatedTimes([id]).get(id),
            leadRun: jobs.leadActivity([id]).get(id),
            ...(conflict ? { conflictingPullRequest: conflict } : {}),
            ...(jobs.awaitingMerge([id]).has(id) ? { mergePending: true } : {}),
            ...(jobs.parkedIds([id]).has(id) ? { parked: true } : {}),
            ...(jobs.withLeadIds([id]).has(id) ? { withLead: true } : {}),
            waitsFor: jobs.waitsFor([id]).get(id) ?? [],
            held: jobs.heldIds([id]).has(id),
          },
        },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (action === "getJobHandoff") {
      const id = z.string().uuid().parse(params.id);
      const job = jobs.get(id);
      if (!job) {
        throw new RequestError(404, "not_found", "Job not found");
      }

      const attempt = jobs.latestAttempt(id);
      const handoff = attempt
        ? {
            ...attempt,
            branch: branchName(job, attempt.generation),
            delivery: jobs.deliveries(id).find((entry) => entry.generation === attempt.generation) ?? null,
          }
        : null;
      return Response.json({ handoff }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "getJobReview") {
      const id = z.string().uuid().parse(params.id);
      const job = jobs.get(id);
      if (!job) {
        throw new RequestError(404, "not_found", "Job not found");
      }

      const attempt = jobs.latestAttempt(id);
      const notes = jobs.reviewNotes(id);
      const generation = attempt?.generation ?? 0;
      const delivery = attempt ? (jobs.deliveries(id).find((entry) => entry.generation === generation) ?? null) : null;
      const unsure = notes.filter((note) => note.kind === "unsure" && note.generation === generation).at(-1);
      const reasons = attempt
        ? reviewReasons({
            delivery: delivery
              ? { status: delivery.status, detail: delivery.detail, mergeWhenGreen: delivery.mergeWhenGreen }
              : null,
            unsure: unsure?.text ?? null,
            questionsAsked: jobs.questionCount(id, generation),
            proofs: jobs.proofs(id).filter((proof) => proof.generation === generation).length,
            sentBack: notes.filter((note) => note.kind === "rework").length,
          })
        : [];
      const feedback = notes
        .filter((note) => note.kind === "rework")
        .map((note) => ({ generation: note.generation, text: note.text, createdAt: note.createdAt }));

      return Response.json(
        {
          review: {
            generation,
            reasons,
            feedback,
            mergeable: jobs.mergeable(id),
            merging: Boolean(delivery?.mergeWhenGreen),
          },
        },
        {
          headers: { "cache-control": "no-store" },
        },
      );
    }

    if (action === "sendBackJob") {
      const id = z.string().uuid().parse(params.id);
      const input = z
        .object({
          version: z.number().int().min(1),
          feedback: z.string().trim().min(1).max(4_000),
          startOver: z.boolean().optional(),
        })
        .strict()
        .parse(await readJson(request, 16_384));
      const job = jobs.sendBack(id, input.version, input.feedback, { startOver: input.startOver });
      return Response.json({ job }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "approveJob") {
      const id = z.string().uuid().parse(params.id);
      const input = z
        .object({ version: z.number().int().min(1) })
        .strict()
        .parse(await readJson(request, 8_192));
      const job = jobs.approveMerge(id, input.version);
      log({
        action: "job.approved",
        summary: `Approved for merging: ${job.title}`,
        jobId: id,
        repositoryId: job.repositoryId,
      });
      return Response.json({ job }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "redeliverJob") {
      const id = z.string().uuid().parse(params.id);
      const input = z
        .object({ version: z.number().int().min(1) })
        .strict()
        .parse(await readJson(request, 8_192));
      const job = jobs.redeliver(id, input.version);
      return Response.json({ job }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "setJobState") {
      const id = z.string().uuid().parse(params.id);
      const input = z
        .object({
          version: z.number().int().min(1),
          state: jobState,
          retryAnyway: z.boolean().optional(),
          startOver: z.boolean().optional(),
        })
        .strict()
        .parse(await readJson(request, 8_192));
      const job = jobs.transitionManually(id, input.version, input.state, {
        retryAnyway: input.retryAnyway,
        startOver: input.startOver,
      });
      return Response.json({ job }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "releaseJob") {
      const id = z.string().uuid().parse(params.id);

      const released = jobs.release(id);
      const job = released ? jobs.get(id) : null;

      if (job) {
        log({
          action: "job.released",
          summary: `Released: ${job.title}`,
          jobId: job.id,
          repositoryId: job.repositoryId,
        });
      }

      return Response.json({ released }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "deleteJob") {
      const id = z.string().uuid().parse(params.id);
      const job = jobs.get(id);

      jobs.delete(id);

      if (job) {
        log({
          action: "job.deleted",
          summary: `Deleted job #${job.number}: ${job.title}`,
          repositoryId: job.repositoryId,
        });
      }

      return Response.json({ deleted: true }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "getJobQuestion") {
      const id = z.string().uuid().parse(params.id);

      if (!jobs.get(id)) {
        throw new RequestError(404, "not_found", "Job not found");
      }

      const question = jobs.question(id);
      // Who holds each asked name that is already saved, so the screen does not change it unasked.
      const repositoryId = jobs.get(id)!.repositoryId;
      const names = question?.secrets.length ? (repositorySecrets?.names(repositoryId) ?? []) : [];
      const protections = names.length ? repositorySecrets!.protections(repositoryId) : {};
      const saved = Object.fromEntries(
        (question?.secrets ?? [])
          .filter((name) => names.includes(name))
          .map((name) => [name, protections[name] ?? null]),
      );

      return Response.json(
        { question: question && { ...question, saved } },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (action === "answerJobQuestion") {
      const id = z.string().uuid().parse(params.id);
      const body = z
        .object({
          answer: z.string().max(3_000).optional(),
          secrets: z
            .array(
              z
                .object({
                  name: environmentName,
                  value: environmentValue,
                  hosts: protectedHosts.nullable().optional(),
                  inBody: z.boolean().optional(),
                })
                .strict(),
            )
            .max(maxSecretRequest)
            .optional(),
        })
        .strict()
        // A full request of long values is larger than a plain answer.
        .parse(await readJson(request, 32_768));
      const question = jobs.answer(id, answerText(id, body));
      const job = jobs.get(id);

      if (job) {
        log({
          action: "job.answered",
          summary: `Answered the agent: ${job.title}`,
          jobId: id,
          repositoryId: job.repositoryId,
        });
      }

      return Response.json({ question }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "getJobNotes") {
      const id = z.string().uuid().parse(params.id);

      if (!jobs.get(id)) {
        throw new RequestError(404, "not_found", "Job not found");
      }

      return Response.json({ notes: jobs.notes(id) }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "getUsage") {
      const search = query(request, ["days", "repositoryId"]);
      const days = search.get("days") ?? "30";

      if (!/^(7|30|90)$/.test(days)) {
        throw new RequestError(400, "invalid_query", "Invalid query");
      }

      const repo = search.get("repositoryId");
      const repositoryId = repo === null ? undefined : z.string().uuid().parse(repo);

      return Response.json(jobs.usageSummary(Number(days), repositoryId), {
        headers: { "cache-control": "no-store" },
      });
    }

    if (action === "listJobProofs") {
      const id = z.string().uuid().parse(params.id);

      if (!jobs.get(id)) {
        throw new RequestError(404, "not_found", "Job not found");
      }

      return Response.json({ proofs: jobs.proofs(id) }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "getJobProof") {
      const id = z.string().uuid().parse(params.id);
      const proofId = z.string().uuid().parse(params.proofId);
      const proof = jobs.proof(id, proofId);

      if (!proof) {
        throw new RequestError(404, "not_found", "Proof not found");
      }

      // Served as an inert file: never rendered as a page, whatever the agent wrote.
      return new Response(new Uint8Array(proof.bytes), {
        headers: {
          "content-type": proof.type,
          "content-security-policy": "default-src 'none'; sandbox",
          "x-content-type-options": "nosniff",
          "cache-control": "private, no-store",
        },
      });
    }

    if (action === "getJobEnvironment") {
      const id = z.string().uuid().parse(params.id);

      if (!jobs.get(id)) {
        throw new RequestError(404, "not_found", "Job not found");
      }

      // Names only. A value can never be read back through the dashboard or the API.
      return Response.json({ names: jobs.environmentNames(id) }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "setJobEnvironment") {
      const id = z.string().uuid().parse(params.id);
      const body = z
        .object({ environment: jobEnvironmentInput })
        .strict()
        .parse(await readJson(request, 256 * 1_024));

      assertCanProtect(
        connectionsAllowed,
        body.environment.some((entry) => entry.hosts),
      );
      const names = jobs.setEnvironment(id, body.environment);
      const job = jobs.get(id);

      if (job) {
        log({
          action: "job.variables",
          summary: `Changed job variables (${names.length ? names.join(", ") : "none left"}): ${job.title}`,
          jobId: id,
          repositoryId: job.repositoryId,
        });
      }

      return Response.json(
        { names },
        {
          headers: { "cache-control": "no-store" },
        },
      );
    }

    if (action === "setJobDependencies") {
      const id = z.string().uuid().parse(params.id);
      const body = z
        .object({ dependsOn: z.array(z.string().uuid()).max(maxDependencies) })
        .strict()
        .parse(await readJson(request, 8_192));

      const dependsOn = jobs.setDependencies(id, body.dependsOn);
      const job = jobs.get(id);

      if (job) {
        log({
          action: "job.dependencies",
          summary: `Now waits for ${dependsOn.length} job${dependsOn.length === 1 ? "" : "s"}: ${job.title}`,
          jobId: id,
          repositoryId: job.repositoryId,
        });
      }

      return Response.json(
        { dependsOn },
        {
          headers: { "cache-control": "no-store" },
        },
      );
    }

    if (action === "dropJobDependency") {
      const id = z.string().uuid().parse(params.id);
      jobs.dropDependency(id, z.string().uuid().parse(params.dependencyId));
      const job = jobs.get(id);

      if (job) {
        log({
          action: "job.dependencies",
          summary: `Stopped waiting for another job: ${job.title}`,
          jobId: id,
          repositoryId: job.repositoryId,
        });
      }

      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    if (action === "setJobArchived" || action === "setGoalArchived") {
      const id = z.string().uuid().parse(params.id);
      const { archived } = z
        .object({ archived: z.boolean() })
        .strict()
        .parse(await readJson(request, 256));

      if (action === "setJobArchived") {
        jobs.setArchived(id, archived);
      } else if (goals) {
        goals.setArchived(id, archived);
      } else {
        throw new RequestError(409, "goals_unavailable", "Goals are not available on this server");
      }

      const subject = action === "setJobArchived" ? jobs.get(id) : goals?.summary(id);

      if (subject) {
        log({
          action: archived ? "work.archived" : "work.restored",
          summary: `${archived ? "Archived" : "Restored"} ${action === "setJobArchived" ? "job" : "goal"}: ${subject.title}`,
          ...(action === "setJobArchived" ? { jobId: id } : {}),
          repositoryId: subject.repositoryId,
        });
      }

      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    if (action === "fixJobConflicts") {
      const id = z.string().uuid().parse(params.id);
      const { version } = z
        .object({ version: z.number().int().min(1) })
        .strict()
        .parse(await readJson(request, 256));
      const job = jobs.fixConflicts(id, version);
      log({
        action: "job.fix_conflicts",
        summary: `Asked for conflicts to be fixed: ${job.title}`,
        jobId: id,
        repositoryId: job.repositoryId,
      });

      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    if (action === "archiveDoneJobs") {
      const { repositoryId } = z
        .object({ repositoryId: z.string().uuid().optional() })
        .strict()
        .parse(await readJson(request, 256));
      const archived = jobs.archiveDone(repositoryId);

      if (archived) {
        log({
          action: "work.archived",
          summary: `Archived ${archived} done job${archived === 1 ? "" : "s"}`,
          ...(repositoryId ? { repositoryId } : {}),
        });
      }

      return Response.json({ archived }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "createJob") {
      const idempotencyKey = z.string().uuid().parse(request.headers.get("idempotency-key"));
      const { environment: environmentInput, ...jobFields } = z
        .record(z.string(), z.unknown())
        .parse(await readJson(request, 512 * 1_024));
      const input = manualJobInput.parse(jobFields);
      assertEnabled(settings, input.provider);
      const environment = jobEnvironmentInput.parse(environmentInput ?? []);
      assertCanProtect(
        connectionsAllowed,
        environment.some((entry) => entry.hosts),
      );
      const repositoryId = z.string().uuid().parse(input.repositoryId);

      if (!repositories.get(repositoryId)) {
        throw new RequestError(404, "not_found", "Repository not found");
      }

      const result = jobs.createIdempotent(input, idempotencyKey, environment);
      return Response.json(result, {
        status: result.created ? 201 : 200,
        headers: { "cache-control": "no-store" },
      });
    }

    return undefined;
  };
}
