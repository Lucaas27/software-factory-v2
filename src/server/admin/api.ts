import type { StoredNote } from "../../progress/notes.ts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  InvalidJobTransitionError,
  jobState,
  listJobsInput,
  manualJobInput,
  maxDependencies,
  type Job,
  type JobInput,
  type JobPage,
  type JobWaitsFor,
} from "../../jobs/model.ts";
import {
  repositoryInput,
  RepositoryConflictError,
  type Repository,
  type RepositoryInput,
} from "../../repositories/model.ts";
import {
  settingsUpdateInput,
  SettingsVersionConflictError,
  type SettingsStore,
} from "../../storage/settings.ts";
import {
  ActiveJobAttemptConflictError,
  DependenciesLockedError,
  DependencyCycleError,
  DependencyNotFoundError,
  JobNotFoundError,
  NoOpenQuestionError,
  JobVersionConflictError,
  RetryLimitError,
  SecretsNotConfiguredError,
  type LatestJobAttempt,
  type StoredQuestion,
} from "../../storage/jobs.ts";
import { jobEnvironmentInput, type JobEnvironmentInput } from "../../secrets/env.ts";
import { branchName } from "../../delivery/conventional.ts";
import { selectableDeliveryMode, type DeliveryMode } from "../../delivery/policy.ts";
import type { StoredDelivery } from "../../delivery/report.ts";
import { enrollmentInput, WorkerCredentialStore } from "../../workers/credentials.ts";
import { errorResponse, readJson, RequestError } from "../http.ts";

type AdminAuth = {
  authenticate(request: Request): unknown | null;
  hasTrustedOrigin(request: Request): boolean;
};

type AdminJobs = {
  get(id: string): Job | null;
  list(input?: z.input<typeof listJobsInput>): JobPage;
  latestAttempt(id: string): LatestJobAttempt | null;
  deliveries(id: string): StoredDelivery[];
  notes(id: string): StoredNote[];
  question(id: string): StoredQuestion | null;
  answer(id: string, text: string): StoredQuestion;
  createIdempotent(
    input: JobInput,
    requestId: string,
    environment?: JobEnvironmentInput,
  ): { job: Job; created: boolean };
  environmentNames(id: string): string[];
  setEnvironment(id: string, environment: JobEnvironmentInput): string[];
  waitsFor(ids: readonly string[]): Map<string, JobWaitsFor[]>;
  setDependencies(id: string, dependsOn: readonly string[]): string[];
  transitionManually(
    id: string,
    expectedVersion: number,
    next: Job["state"],
    options?: { retryAnyway?: boolean },
  ): Job;
};

type AdminRepositories = {
  get(id: string): Repository | null;
  ensure(input: RepositoryInput): Repository;
  setDeliveryMode(id: string, mode: DeliveryMode | null): Repository;
  listPage(input: { limit?: number; cursor?: string }): { repositories: Repository[]; nextCursor: string | null };
};

type Dependencies = {
  auth: AdminAuth;
  jobs: AdminJobs;
  repositories: AdminRepositories;
  workers: WorkerCredentialStore;
  settings: SettingsStore;
  isIdempotencyConflict(error: unknown): boolean;
};

type AdminAction =
  | "listJobs"
  | "getJob"
  | "getJobHandoff"
  | "setJobState"
  | "createJob"
  | "getJobEnvironment"
  | "getJobNotes"
  | "getJobQuestion"
  | "answerJobQuestion"
  | "setJobEnvironment"
  | "setJobDependencies"
  | "listRepositories"
  | "listWorkers"
  | "getSettings"
  | "updateSettings"
  | "putRepository"
  | "enrollWorker"
  | "revokeWorker";
type Params = { id?: string; provider?: string; owner?: string; name?: string };

function query(request: Request, allowed: string[]): URLSearchParams {
  const search = new URL(request.url).searchParams;

  for (const key of search.keys()) {
    if (!allowed.includes(key) || search.getAll(key).length !== 1) {
      throw new RequestError(400, "invalid_query", "Invalid query");
    }
  }

  return search;
}

function limitFrom(search: URLSearchParams): number {
  const value = search.get("limit");

  if (value === null) {
    return 50;
  }

  if (!/^[1-9]\d{0,2}$/.test(value) || Number(value) > 100) {
    throw new RequestError(400, "invalid_query", "Invalid query");
  }

  return Number(value);
}

function decodeCursor(value: string) {
  try {
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(value)) {
      throw new Error("Invalid cursor");
    }

    const raw = Buffer.from(value, "base64url");
    if (raw.toString("base64url") !== value) {
      throw new Error("Invalid cursor");
    }

    return listJobsInput.shape.cursor.unwrap().parse(JSON.parse(raw.toString("utf8")));
  } catch {
    throw new RequestError(400, "invalid_cursor", "Invalid cursor");
  }
}

export function createAdminApi({ auth, jobs, repositories, workers, settings, isIdempotencyConflict }: Dependencies) {
  return async function handle(action: AdminAction, request: Request, params: Params = {}): Promise<Response> {
    const requestId = randomUUID();

    try {
      if (!auth.authenticate(request)) {
        return errorResponse(401, "unauthorized", "Authentication required", requestId);
      }

      const readAction = action === "listJobs"
        || action === "getJob"
        || action === "getJobHandoff"
        || action === "getJobEnvironment"
        || action === "getJobNotes"
        || action === "getJobQuestion"
        || action === "listRepositories"
        || action === "listWorkers"
        || action === "getSettings";
      const expectedMethod = readAction
        ? "GET"
        : action === "putRepository" || action === "updateSettings" || action === "setJobEnvironment"
          || action === "setJobDependencies" || action === "answerJobQuestion"
          ? "PUT"
          : action === "revokeWorker"
            ? "DELETE"
            : action === "setJobState"
              ? "PATCH"
              : "POST";

      if (request.method !== expectedMethod) {
        throw new RequestError(405, "method_not_allowed", `${expectedMethod} is required`);
      }

      if (!readAction && !auth.hasTrustedOrigin(request)) {
        throw new RequestError(403, "forbidden", "Request origin is not allowed");
      }

      if (action === "listJobs") {
        const search = query(request, ["limit", "cursor"]);
        const cursor = search.get("cursor");
        const page = jobs.list({
          limit: limitFrom(search),
          ...(cursor !== null ? { cursor: decodeCursor(cursor) } : {}),
        });
        const nextCursor = page.nextCursor
          ? Buffer.from(JSON.stringify(page.nextCursor)).toString("base64url")
          : null;

        const waiting = jobs.waitsFor(page.jobs.map((job) => job.id));
        const listed = page.jobs.map((job) => ({ ...job, waitsFor: waiting.get(job.id) ?? [] }));

        return Response.json({ jobs: listed, nextCursor }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "getJob") {
        const id = z.string().uuid().parse(params.id);
        const job = jobs.get(id);

        if (!job) {
          throw new RequestError(404, "not_found", "Job not found");
        }

        return Response.json(
          { job: { ...job, waitsFor: jobs.waitsFor([id]).get(id) ?? [] } },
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

      if (action === "setJobState") {
        const id = z.string().uuid().parse(params.id);
        const input = z.object({
          version: z.number().int().min(1),
          state: jobState,
          retryAnyway: z.boolean().optional(),
        }).strict().parse(await readJson(request, 8_192));
        const job = jobs.transitionManually(id, input.version, input.state, { retryAnyway: input.retryAnyway });
        return Response.json({ job }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "listRepositories") {
        const search = query(request, ["limit", "cursor"]);
        const cursor = search.get("cursor");
        const page = repositories.listPage({
          limit: limitFrom(search),
          ...(cursor !== null ? { cursor: z.string().uuid().parse(cursor) } : {}),
        });
        return Response.json(page, { headers: { "cache-control": "no-store" } });
      }

      if (action === "listWorkers") {
        const search = query(request, ["limit", "cursor"]);
        const cursor = search.get("cursor");
        const page = workers.listPage({
          limit: limitFrom(search),
          ...(cursor !== null ? { cursor: z.string().uuid().parse(cursor) } : {}),
        });
        return Response.json(page, { headers: { "cache-control": "no-store" } });
      }

      if (action === "getSettings") {
        return Response.json({ settings: settings.get() }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "updateSettings") {
        const input = settingsUpdateInput.parse(await readJson(request, 8_192));
        return Response.json({ settings: settings.update(input) }, {
          headers: { "cache-control": "no-store" },
        });
      }

      if (action === "putRepository") {
        const body = z.object({
          defaultBranch: z.string(),
          // "inherit" follows the global default. Merging is not selectable yet.
          deliveryMode: z.union([z.literal("inherit"), selectableDeliveryMode]).optional(),
        }).strict().parse(await readJson(request, 8_192));
        const input = repositoryInput.parse({ ...params, defaultBranch: body.defaultBranch });
        let repository = repositories.ensure(input);

        if (body.deliveryMode !== undefined) {
          repository = repositories.setDeliveryMode(repository.id, body.deliveryMode === "inherit" ? null : body.deliveryMode);
        }

        return Response.json({ repository }, {
          headers: { "cache-control": "no-store" },
        });
      }

      if (action === "getJobQuestion") {
        const id = z.string().uuid().parse(params.id);

        if (!jobs.get(id)) {
          throw new RequestError(404, "not_found", "Job not found");
        }

        return Response.json({ question: jobs.question(id) }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "answerJobQuestion") {
        const id = z.string().uuid().parse(params.id);
        const body = z.object({ answer: z.string() }).strict().parse(await readJson(request, 16_384));

        return Response.json({ question: jobs.answer(id, body.answer) }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "getJobNotes") {
        const id = z.string().uuid().parse(params.id);

        if (!jobs.get(id)) {
          throw new RequestError(404, "not_found", "Job not found");
        }

        return Response.json({ notes: jobs.notes(id) }, { headers: { "cache-control": "no-store" } });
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
        const body = z.object({ environment: jobEnvironmentInput }).strict().parse(await readJson(request, 256 * 1_024));

        return Response.json({ names: jobs.setEnvironment(id, body.environment) }, {
          headers: { "cache-control": "no-store" },
        });
      }

      if (action === "setJobDependencies") {
        const id = z.string().uuid().parse(params.id);
        const body = z.object({ dependsOn: z.array(z.string().uuid()).max(maxDependencies) }).strict()
          .parse(await readJson(request, 8_192));

        return Response.json({ dependsOn: jobs.setDependencies(id, body.dependsOn) }, {
          headers: { "cache-control": "no-store" },
        });
      }

      if (action === "enrollWorker") {
        const input = enrollmentInput.parse(await readJson(request, 8_192));
        return Response.json(workers.issueEnrollment(input), {
          status: 201,
          headers: { "cache-control": "no-store" },
        });
      }

      if (action === "revokeWorker") {
        workers.revoke(z.string().uuid().parse(params.id));
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }

      const idempotencyKey = z.string().uuid().parse(request.headers.get("idempotency-key"));
      const { environment: environmentInput, ...jobFields } = z.record(z.string(), z.unknown())
        .parse(await readJson(request, 512 * 1_024));
      const input = manualJobInput.parse(jobFields);
      const environment = jobEnvironmentInput.parse(environmentInput ?? []);
      const repositoryId = z.string().uuid().parse(input.repositoryId);

      if (!repositories.get(repositoryId)) {
        throw new RequestError(404, "not_found", "Repository not found");
      }

      const result = jobs.createIdempotent(input, idempotencyKey, environment);
      return Response.json(result, {
        status: result.created ? 201 : 200,
        headers: { "cache-control": "no-store" },
      });
    } catch (error) {
      if (error instanceof RequestError) {
        return errorResponse(error.status, error.code, error.message, requestId);
      }

      if (error instanceof z.ZodError) {
        return errorResponse(400, "invalid_input", "Invalid request", requestId);
      }

      if (error instanceof JobNotFoundError) {
        return errorResponse(404, "not_found", "Job not found", requestId);
      }

      if (error instanceof DependencyNotFoundError) {
        return errorResponse(404, "dependency_not_found", error.message, requestId);
      }

      if (error instanceof DependencyCycleError) {
        return errorResponse(409, "dependency_cycle", error.message, requestId);
      }

      if (error instanceof DependenciesLockedError) {
        return errorResponse(409, "dependencies_locked", error.message, requestId);
      }

      if (error instanceof JobVersionConflictError) {
        return errorResponse(409, "conflict", "Job changed; refresh it before trying again", requestId);
      }

      if (error instanceof NoOpenQuestionError) {
        return errorResponse(409, "no_open_question", "The job is not waiting for an answer", requestId);
      }

      if (error instanceof SecretsNotConfiguredError) {
        return errorResponse(
          409,
          "secrets_not_configured",
          "Set FACTORY_SECRET_KEY on the control plane to store job environment variables",
          requestId,
        );
      }

      if (error instanceof RetryLimitError) {
        return errorResponse(
          409,
          "retry_limit",
          `${error.message}. Retry anyway to run it again.`,
          requestId,
        );
      }

      if (error instanceof ActiveJobAttemptConflictError) {
        return errorResponse(409, "conflict", "An active worker attempt prevents changing this job", requestId);
      }

      if (error instanceof InvalidJobTransitionError) {
        return errorResponse(409, "conflict", "This job cannot be moved to the requested state", requestId);
      }

      if (error instanceof RepositoryConflictError || error instanceof SettingsVersionConflictError
          || isIdempotencyConflict(error)) {
        return errorResponse(409, "conflict", "Request conflicts with existing data", requestId);
      }

      console.error("Admin API request failed", { requestId });
      return errorResponse(500, "internal_error", "Request failed", requestId, action !== "enrollWorker");
    }
  };
}
