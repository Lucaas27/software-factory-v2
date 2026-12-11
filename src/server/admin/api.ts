import { randomUUID } from "node:crypto";
import { z } from "zod";
import { modelDefaultInput } from "../../agents/model-names.ts";
import { type AgentSignIns, SignInError } from "../../agents/sign-in.ts";
import { type AuditType, auditTypes } from "../../audit-types.ts";
import { branchName, changeType } from "../../delivery/conventional.ts";
import { type DeliveryMode, selectableDeliveryMode } from "../../delivery/policy.ts";
import type { StoredDelivery } from "../../delivery/report.ts";
import { NEW_PROJECT_ID, newProjectProblem, type ProjectRepository } from "../../goals/new-project.ts";
import { type GoalIssue, goalPlan, maxGoalIssues, maxIssueBody, planProblem } from "../../goals/plan.ts";
import {
  agentChoice,
  InvalidJobTransitionError,
  type Job,
  type JobInput,
  type JobPage,
  type JobWaitsFor,
  jobState,
  listJobsInput,
  manualJobInput,
  maxDependencies,
} from "../../jobs/model.ts";
import { reviewReasons } from "../../jobs/review.ts";
import type { PlaybookDocument } from "../../playbook/files.ts";
import type { StoredNote } from "../../progress/notes.ts";
import type { ProofSummary } from "../../proofs/model.ts";
import { ReleasePublishError } from "../../releases/github.ts";
import { bumpFor, nextVersion, releaseNotes } from "../../releases/plan.ts";
import { NothingToReleaseError, publishRelease } from "../../releases/publish.ts";
import {
  type Repository,
  RepositoryConflictError,
  type RepositoryInput,
  repositoryChecks,
  repositoryInput,
  repositoryPlaybook,
} from "../../repositories/model.ts";
import { RepositoryCreationError, RepositoryNameTakenError } from "../../scm/github-create.ts";
import { type ScmIssuePage, ScmReadError } from "../../scm/index.ts";
import { type JobEnvironmentInput, jobEnvironmentInput } from "../../secrets/env.ts";
import { SourcePathError, type SourceTarget, type SourceView } from "../../source/browse.ts";
import type { AgentModelStore } from "../../storage/agent-models.ts";
import type { AuditEntry, AuditRecord, AuditStore } from "../../storage/audit.ts";
import { type Decision, personEntry } from "../../storage/decisions.ts";
import {
  type Goal,
  type GoalJob,
  type GoalMessage,
  GoalNotFoundError,
  GoalStateError,
  type GoalStore,
  type GoalSummary,
  goalInput,
  type StoredPlan,
} from "../../storage/goals.ts";
import type { UsageSummary } from "../../storage/jobs.ts";
import {
  ActiveJobAttemptConflictError,
  AgentLockedError,
  DependenciesLockedError,
  DependencyCycleError,
  DependencyNotFoundError,
  JobNotArchivableError,
  JobNotDeletableError,
  JobNotFoundError,
  type JobStore,
  JobVersionConflictError,
  type LatestJobAttempt,
  NoConflictError,
  NoOpenQuestionError,
  RetryLimitError,
  type ReviewNote,
  SecretsNotConfiguredError,
  type StoredQuestion,
} from "../../storage/jobs.ts";
import { type Release, type ReleaseCandidate, ReleaseConflictError } from "../../storage/releases.ts";
import { RepositoryBusyError, RepositoryRemovedError } from "../../storage/repositories.ts";
import { type SettingsStore, SettingsVersionConflictError, settingsUpdateInput } from "../../storage/settings.ts";
import { TokenKeyMissingError, type TokenName, type TokenStatus, tokenName, tokenValue } from "../../storage/tokens.ts";
import { enrollmentInput, type WorkerCredentialStore } from "../../workers/credentials.ts";
import { errorResponse, RequestError, readJson } from "../http.ts";

type AdminAuth = {
  authenticate(request: Request): unknown | null;
  hasTrustedOrigin(request: Request): boolean;
};

type AdminJobs = {
  setAgent: JobStore["setAgent"];
  get(id: string): Job | null;
  list(input?: z.input<typeof listJobsInput>): JobPage;
  latestAttempt(id: string): LatestJobAttempt | null;
  deliveries(id: string): StoredDelivery[];
  notes(id: string): StoredNote[];
  usageSummary(days: number, repositoryId?: string): UsageSummary;
  proofs(id: string): ProofSummary[];
  proof(jobId: string, id: string): { type: string; bytes: Uint8Array } | null;
  question(id: string): StoredQuestion | null;
  questionCount(id: string, generation: number): number;
  reviewNotes(id: string): ReviewNote[];
  sendBack(id: string, expectedVersion: number, feedback: string): Job;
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
  dropDependency(id: string, dependencyId: string): void;
  conflicting(ids: readonly string[]): Map<string, number>;
  fixConflicts(id: string, expectedVersion: number): Job;
  setArchived(id: string, archived: boolean): void;
  archiveDone(repositoryId?: string): number;
  heldIds(ids: readonly string[]): Set<string>;
  release(id: string): boolean;
  delete(id: string): void;
  jobsForIssues(repositoryId: string, provider: "github", issueIds: readonly string[]): Map<string, string>;
  create(input: JobInput): { job: Job; imported: boolean };
  transitionManually(id: string, expectedVersion: number, next: Job["state"], options?: { retryAnyway?: boolean }): Job;
};

type AdminRepositories = {
  remove(id: string): void;
  get(id: string): Repository | null;
  find(input: RepositoryInput): Repository | null;
  setEnabled(id: string, enabled: boolean): Repository;
  setAutoRelease(id: string, autoRelease: boolean): Repository;
  setChecks(id: string, checks: readonly string[]): Repository;
  setPlaybook(id: string, playbook: string): Repository;
  ensure(input: RepositoryInput): Repository;
  setDeliveryMode(id: string, mode: DeliveryMode | null): Repository;
  listPage(input: { limit?: number; cursor?: string }): { repositories: Repository[]; nextCursor: string | null };
};

type IssueReader = { listOpenIssues(owner: string, repository: string): Promise<ScmIssuePage> };
type AdminTokens = {
  list(): TokenStatus[];
  set(name: TokenName, value: string): TokenStatus;
  remove(name: TokenName): TokenStatus;
};

type AdminAudit = {
  record(entry: AuditRecord): void;
  timeline(input: { limit?: number; before?: number; repositoryId?: string }): AuditEntry[];
  page: AuditStore["page"];
};

type AdminGoals = {
  get: GoalStore["get"];
  setAgent: GoalStore["setAgent"];
  setPlanner(id: string, choice: z.input<typeof agentChoice> | null): void;
  create(input: z.input<typeof goalInput>, now?: number, issues?: readonly GoalIssue[]): Goal;
  issuesOf: GoalStore["issuesOf"];
  list(input: { repositoryId?: string; archived?: boolean }): GoalSummary[];
  setArchived(id: string, archived: boolean): void;
  summary(id: string): GoalSummary | null;
  latestPlan(id: string): StoredPlan | null;
  messages(id: string, after?: number): GoalMessage[];
  jobsOf(id: string): GoalJob[];
  writePlan: GoalStore["writePlan"];
  assertApprovable: GoalStore["assertApprovable"];
  assignRepository: GoalStore["assignRepository"];
  say(id: string, text: string): { message: GoalMessage; replanning: boolean };
  approve(id: string, plan: unknown, options?: { held?: boolean; replaced?: number[] }): string[];
  cancel(id: string): Goal;
  approvePhases(id: string, plan: unknown): string[];
  startPhase(id: string): void;
  detail: GoalStore["detail"];
};

type AdminDecisions = {
  list(input: { repositoryId?: string; archived?: boolean; limit?: number }): Decision[];
  get(id: number): Decision | null;
  add(input: z.input<typeof personEntry>): Decision;
  setArchived(id: number, archived: boolean): Decision | null;
};

type AdminSource = {
  view(target: SourceTarget, input: { branch?: string | null; path?: string | null }): Promise<SourceView>;
};

type AdminReleases = {
  candidates(repositoryId: string): ReleaseCandidate[];
  history(repositoryId: string, limit?: number): Release[];
  last(repositoryId: string): Release | null;
  record(input: {
    repositoryId: string;
    version: string;
    notes: string;
    url: string | null;
    jobIds: string[];
  }): Release;
};

type ReleasePublisher = {
  merged(owner: string, name: string, number: number): Promise<boolean>;
  create(
    owner: string,
    name: string,
    input: { tag: string; target: string; title: string; notes: string },
  ): Promise<string | null>;
};

type Dependencies = {
  auth: AdminAuth;
  jobs: AdminJobs;
  repositories: AdminRepositories;
  workers: WorkerCredentialStore;
  settings: SettingsStore;
  // Reads open issues from GitHub. Absent (or a getter returning null) when no read token is set.
  githubIssues?: IssueReader | (() => IssueReader | null) | null;
  // Tokens entered in Settings. Absent where the server keeps tokens only in its environment.
  tokens?: AdminTokens;
  // The audit timeline. Absent in tests that do not need it.
  audit?: AdminAudit;
  // The playbooks that ship with the factory, for the Playbooks page.
  builtInPlaybooks?: () => Promise<PlaybookDocument[]>;
  // Goals and their plans. Absent in tests that do not need them.
  goals?: AdminGoals;
  // Signs Codex and Copilot in on this machine. Absent where jobs do not run here.
  agents?: Pick<AgentSignIns, "status" | "start" | "cancel" | "signOut">;
  // Creates a repository for a new project, on the signed-in person's account. Absent where that is not possible.
  projects?: { create(repository: ProjectRepository): Promise<{ owner: string; name: string; defaultBranch: string }> };
  // Decisions and notes for the Reference page. Absent in tests that do not need them.
  decisions?: AdminDecisions;
  // Read-only file browser over the local worker's checkouts. Absent where no worker shares this machine.
  source?: AdminSource;
  // Releases cut from merged jobs. The publisher is null when no GitHub publish token is set.
  releases?: AdminReleases;
  releasePublisher?: () => ReleasePublisher | null;
  agentModels?: Pick<AgentModelStore, "list" | "defaults" | "setDefault">;
  limits?: { list(): unknown[] };
  // How big the database file is. Absent in tests that do not need it.
  storageSize?: () => { bytes: number; freeBytes: number };
  isIdempotencyConflict(error: unknown): boolean;
};

type AdminAction =
  | "listJobs"
  | "getJob"
  | "getJobHandoff"
  | "getJobReview"
  | "sendBackJob"
  | "setJobState"
  | "createJob"
  | "getJobEnvironment"
  | "getJobNotes"
  | "getUsage"
  | "listJobProofs"
  | "getJobProof"
  | "getJobQuestion"
  | "answerJobQuestion"
  | "setJobEnvironment"
  | "setJobDependencies"
  | "dropJobDependency"
  | "fixJobConflicts"
  | "setJobArchived"
  | "archiveDoneJobs"
  | "setGoalArchived"
  | "writeGoalPlan"
  | "releaseJob"
  | "deleteJob"
  | "listRepositoryIssues"
  | "importRepositoryIssues"
  | "listRepositories"
  | "listWorkers"
  | "getSettings"
  | "listModels"
  | "setModelDefault"
  | "setJobAgent"
  | "setGoalAgent"
  | "setGoalPlanner"
  | "startGoalPhase"
  | "clearGoalPlanner"
  | "updateSettings"
  | "putRepository"
  | "removeRepository"
  | "enrollWorker"
  | "revokeWorker"
  | "listTokens"
  | "getLimits"
  | "listAgents"
  | "signInAgent"
  | "cancelAgentSignIn"
  | "signOutAgent"
  | "listAudit"
  | "listDecisions"
  | "getSource"
  | "getReleases"
  | "getStorage"
  | "publishRelease"
  | "createDecision"
  | "archiveDecision"
  | "listPlaybooks"
  | "listGoals"
  | "getGoal"
  | "createGoal"
  | "listGoalMessages"
  | "sendGoalMessage"
  | "approveGoal"
  | "cancelGoal"
  | "setToken"
  | "removeToken";
type Params = {
  id?: string;
  dependencyId?: string;
  proofId?: string;
  provider?: string;
  owner?: string;
  name?: string;
};

function query(request: Request, allowed: string[]): URLSearchParams {
  const search = new URL(request.url).searchParams;

  for (const key of search.keys()) {
    if (!allowed.includes(key) || search.getAll(key).length !== 1) {
      throw new RequestError(400, "invalid_query", "Invalid query");
    }
  }

  return search;
}

const auditType = z.enum(Object.keys(auditTypes) as [AuditType, ...AuditType[]]);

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

const jobProviders = z.enum(["claude", "codex", "copilot"]);

function assertEnabled(settings: Pick<SettingsStore, "get">, provider: string): void {
  if (!(settings.get().enabledProviders as string[]).includes(provider)) {
    throw new RequestError(409, "provider_disabled", "That agent is switched off in Settings");
  }
}

const deliveryWords: Record<string, string> = {
  inherit: "the default",
  manual: "keep the branch",
  open_pr: "open a pull request",
  auto_merge: "open and merge a pull request",
};

export function createAdminApi({
  auth,
  jobs,
  repositories,
  workers,
  settings,
  githubIssues = null,
  tokens,
  audit,
  builtInPlaybooks,
  goals,
  projects,
  agents,
  decisions,
  source,
  releases,
  releasePublisher,
  agentModels,
  limits,
  storageSize,
  isIdempotencyConflict,
}: Dependencies) {
  // The timeline must never stop the action it describes.
  /** The open issues of a GitHub repository, read with the person's connection. */
  const openIssues = async (repository: { provider: string; owner: string; name: string }) => {
    if (repository.provider !== "github") {
      throw new RequestError(409, "unsupported_provider", "Importing issues works for GitHub repositories only");
    }

    const reader = typeof githubIssues === "function" ? githubIssues() : githubIssues;

    if (!reader) {
      throw new RequestError(
        409,
        "github_not_configured",
        "Sign out and sign in with GitHub again to read GitHub issues",
      );
    }

    return reader.listOpenIssues(repository.owner, repository.name);
  };

  const log = (entry: AuditRecord) => {
    try {
      audit?.record(entry);
    } catch (error) {
      console.error("Could not write the audit log", error instanceof Error ? error.message : error);
    }
  };

  return async function handle(action: AdminAction, request: Request, params: Params = {}): Promise<Response> {
    const requestId = randomUUID();

    try {
      if (!auth.authenticate(request)) {
        return errorResponse(401, "unauthorized", "Authentication required", requestId);
      }

      const readAction =
        action === "listJobs" ||
        action === "getJob" ||
        action === "getJobHandoff" ||
        action === "getJobReview" ||
        action === "getJobEnvironment" ||
        action === "getJobNotes" ||
        action === "getUsage" ||
        action === "listJobProofs" ||
        action === "getJobProof" ||
        action === "getJobQuestion" ||
        action === "listRepositoryIssues" ||
        action === "listRepositories" ||
        action === "listWorkers" ||
        action === "getSettings" ||
        action === "listModels" ||
        action === "listTokens" ||
        action === "getLimits" ||
        action === "listAgents" ||
        action === "listAudit" ||
        action === "listDecisions" ||
        action === "getSource" ||
        action === "getReleases" ||
        action === "getStorage" ||
        action === "listPlaybooks" ||
        action === "listGoals" ||
        action === "getGoal" ||
        action === "listGoalMessages";
      const expectedMethod = readAction
        ? "GET"
        : action === "putRepository" ||
            action === "updateSettings" ||
            action === "setJobEnvironment" ||
            action === "setJobDependencies" ||
            action === "answerJobQuestion" ||
            action === "setToken" ||
            action === "setModelDefault" ||
            action === "setJobAgent" ||
            action === "setGoalAgent" ||
            action === "setGoalPlanner"
          ? "PUT"
          : action === "revokeWorker" ||
              action === "removeToken" ||
              action === "dropJobDependency" ||
              action === "removeRepository" ||
              action === "deleteJob" ||
              action === "cancelAgentSignIn" ||
              action === "clearGoalPlanner"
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
        const listed = page.jobs.map((job) => ({
          ...job,
          ...(conflicts.has(job.id) ? { conflictingPullRequest: conflicts.get(job.id) } : {}),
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
              ...(conflict ? { conflictingPullRequest: conflict } : {}),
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
        const delivery = attempt
          ? (jobs.deliveries(id).find((entry) => entry.generation === generation) ?? null)
          : null;
        const unsure = notes.filter((note) => note.kind === "unsure" && note.generation === generation).at(-1);
        const reasons = attempt
          ? reviewReasons({
              delivery: delivery ? { status: delivery.status, detail: delivery.detail } : null,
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
          { review: { generation, reasons, feedback } },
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
          })
          .strict()
          .parse(await readJson(request, 16_384));
        const job = jobs.sendBack(id, input.version, input.feedback);
        return Response.json({ job }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "setJobState") {
        const id = z.string().uuid().parse(params.id);
        const input = z
          .object({
            version: z.number().int().min(1),
            state: jobState,
            retryAnyway: z.boolean().optional(),
          })
          .strict()
          .parse(await readJson(request, 8_192));
        const job = jobs.transitionManually(id, input.version, input.state, { retryAnyway: input.retryAnyway });
        return Response.json({ job }, { headers: { "cache-control": "no-store" } });
      }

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

      if (
        action === "listGoals" ||
        action === "getGoal" ||
        action === "createGoal" ||
        action === "listGoalMessages" ||
        action === "sendGoalMessage" ||
        action === "approveGoal" ||
        action === "cancelGoal" ||
        action === "writeGoalPlan" ||
        action === "startGoalPhase"
      ) {
        if (!goals) {
          throw new RequestError(409, "goals_unavailable", "Goals are not available on this server");
        }

        if (action === "listGoals") {
          const search = query(request, ["repositoryId", "archived"]);
          const repositoryFilter = search.get("repositoryId");
          return Response.json(
            {
              goals: goals.list({
                archived: search.get("archived") === "true",
                ...(repositoryFilter === null ? {} : { repositoryId: z.string().uuid().parse(repositoryFilter) }),
              }),
            },
            { headers: { "cache-control": "no-store" } },
          );
        }

        if (action === "getGoal") {
          const id = z.string().uuid().parse(params.id);
          const goal = goals.summary(id);

          if (!goal) {
            throw new RequestError(404, "not_found", "Goal not found");
          }

          return Response.json(goals.detail(id), { headers: { "cache-control": "no-store" } });
        }

        if (action !== "createGoal") {
          const id = z.string().uuid().parse(params.id);
          const goal = goals.summary(id);

          if (!goal) {
            throw new RequestError(404, "not_found", "Goal not found");
          }

          try {
            if (action === "listGoalMessages") {
              const search = query(request, ["after"]);
              const after = search.get("after") ?? "0";

              if (!/^\d{1,16}$/.test(after)) {
                throw new RequestError(400, "invalid_query", "Invalid query");
              }

              return Response.json(
                { messages: goals.messages(id, Number(after)) },
                {
                  headers: { "cache-control": "no-store" },
                },
              );
            }

            if (action === "sendGoalMessage") {
              const body = z
                .object({ text: z.string() })
                .strict()
                .parse(await readJson(request, 16_384));
              const result = goals.say(id, body.text);
              return Response.json(result, { status: 201, headers: { "cache-control": "no-store" } });
            }

            if (action === "writeGoalPlan") {
              goals.writePlan(id);
              return Response.json({ goal: goals.summary(id) }, { headers: { "cache-control": "no-store" } });
            }

            if (action === "startGoalPhase") {
              goals.startPhase(id);
              log({
                action: "goal.phase_started",
                summary: `Started planning "${goal.title}"`,
                repositoryId: goal.repositoryId,
              });
              return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
            }

            if (action === "approveGoal") {
              const body = z
                .object({ plan: z.unknown(), held: z.boolean().optional() })
                .strict()
                .parse(await readJson(request, 400_000));
              const checked = goalPlan.safeParse(body.plan);

              if (!checked.success) {
                throw new RequestError(
                  400,
                  "invalid_plan",
                  `The plan can't be approved yet: ${planProblem(checked.error)}`,
                );
              }

              if (checked.data.phases) {
                const goalIds = goals.approvePhases(id, checked.data);
                log({
                  action: "goal.approved",
                  summary: `Approved the split of "${goal.title}" into ${goalIds.length} phases`,
                  repositoryId: goal.repositoryId,
                });
                return Response.json(
                  { jobIds: [], goalIds, goal: goals.summary(id) },
                  {
                    headers: { "cache-control": "no-store" },
                  },
                );
              }

              let repositoryId = goal.repositoryId;

              if (repositoryId === NEW_PROJECT_ID) {
                goals.assertApprovable(id);
                const missing = newProjectProblem(checked.data);

                if (missing) {
                  throw new RequestError(400, "invalid_plan", `The plan can't be approved yet: ${missing}`);
                }

                if (!projects) {
                  throw new RequestError(409, "projects_unavailable", "This server cannot create repositories");
                }

                const created = await projects.create(checked.data.repository!);
                const repository = repositories.ensure({ provider: "github", ...created });
                // Saved before the jobs, so a failure after this does not try to create the repository again.
                goals.assignRepository(id, repository.id);
                repositoryId = repository.id;
                log({
                  action: "repository.created",
                  summary: `Created ${created.owner}/${created.name} on GitHub for "${goal.title}"`,
                  repositoryId,
                });
              }

              const replaced: number[] = [];
              const jobIds = goals.approve(id, checked.data, { held: body.held, replaced });
              log({
                action: "goal.approved",
                summary:
                  `Approved the plan for "${goal.title}": ${jobIds.length} job${jobIds.length === 1 ? "" : "s"}` +
                  (body.held ? ", held" : "") +
                  (replaced.length ? `, replacing #${replaced.join(", #")}` : ""),
                repositoryId,
              });
              return Response.json({ jobIds, goal: goals.summary(id) }, { headers: { "cache-control": "no-store" } });
            }

            const cancelled = goals.cancel(id);
            log({
              action: "goal.cancelled",
              summary: `Cancelled the goal "${goal.title}"`,
              repositoryId: goal.repositoryId,
            });
            return Response.json({ goal: goals.summary(cancelled.id) }, { headers: { "cache-control": "no-store" } });
          } catch (error) {
            if (error instanceof GoalStateError) {
              throw new RequestError(409, "goal_state", error.message);
            }

            if (error instanceof RepositoryNameTakenError || error instanceof RepositoryCreationError) {
              throw new RequestError(409, "repository_not_created", error.message);
            }

            throw error;
          }
        }

        const body = (await readJson(request, 64 * 1_024)) as Record<string, unknown> | null;

        if (body && typeof body === "object" && "newProject" in body) {
          const { newProject: _, ...input } = goalInput
            .omit({ repositoryId: true })
            .extend({ newProject: z.literal(true) })
            .parse(body);
          assertEnabled(settings, input.provider);
          input.planner && assertEnabled(settings, input.planner.provider);
          const goal = goals.create({ ...input, repositoryId: NEW_PROJECT_ID });
          log({
            action: "goal.created",
            summary: `Set a goal for a new project: ${goal.title}`,
            jobId: goal.plannerJobId,
          });
          return Response.json(
            { goal: goals.summary(goal.id) },
            { status: 201, headers: { "cache-control": "no-store" } },
          );
        }

        const { issues: numbers, ...input } = goalInput
          .extend({
            issues: z
              .array(z.number().int().positive().safe())
              .min(1)
              .max(maxGoalIssues)
              .refine((values) => new Set(values).size === values.length)
              .optional(),
          })
          .parse(body);
        assertEnabled(settings, input.provider);
        input.planner && assertEnabled(settings, input.planner.provider);
        const repository = repositories.get(input.repositoryId);

        if (!repository) {
          throw new RequestError(404, "not_found", "Repository not found");
        }

        let chosen: GoalIssue[] = [];

        if (numbers) {
          const page = await openIssues(repository);
          const open = new Map(page.issues.map((issue) => [issue.number, issue]));
          const missing = numbers.filter((number) => !open.has(number));

          if (missing.length) {
            throw new RequestError(404, "issue_not_found", `Issue ${missing.join(", ")} is not an open issue`);
          }

          chosen = numbers.map((number) => {
            const { title, url, body } = open.get(number)!;
            return { number, title, url, body: body.slice(0, maxIssueBody) };
          });
        }

        const goal = goals.create(input, Date.now(), chosen);
        log({
          action: "goal.created",
          summary: `Set a goal for ${repository.owner}/${repository.name}: ${goal.title}`,
          jobId: goal.plannerJobId,
          repositoryId: repository.id,
        });
        return Response.json(
          { goal: goals.summary(goal.id) },
          { status: 201, headers: { "cache-control": "no-store" } },
        );
      }

      if (action === "listAgents") {
        const stored = new Map(tokens?.list().map((token) => [token.name, token.source]) ?? []);
        const tokenFor = { claude: "claude_oauth", codex: "codex_api_key", copilot: "copilot_token" } as const;
        const list = await Promise.all(
          jobProviders.options.map(async (provider) => {
            const status = provider === "claude" ? undefined : await agents?.status(provider);
            const method = stored.get(tokenFor[provider]) ? "token" : status?.signedIn ? "sign-in" : null;

            return {
              provider,
              canSignIn: Boolean(status),
              installed: status?.installed ?? true,
              ready: method !== null && (status?.installed ?? true),
              method,
              pending: status?.pending ?? null,
              error: status?.error ?? null,
            };
          }),
        );
        return Response.json({ agents: list }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "signInAgent" || action === "cancelAgentSignIn" || action === "signOutAgent") {
        if (!agents) {
          throw new RequestError(409, "agents_unavailable", "Agents are signed in on the machine that runs the jobs");
        }

        const provider = z.enum(["codex", "copilot"]).parse(params.id);

        if (action === "signInAgent") {
          try {
            return Response.json(
              { pending: await agents.start(provider) },
              { headers: { "cache-control": "no-store" } },
            );
          } catch (error) {
            if (error instanceof SignInError) {
              throw new RequestError(409, "sign_in_failed", error.message);
            }

            throw error;
          }
        }

        await (action === "cancelAgentSignIn" ? agents.cancel(provider) : agents.signOut(provider));

        if (action === "signOutAgent") {
          log({ action: "agent.signed_out", summary: `Signed ${provider} out` });
        }

        return Response.json({}, { headers: { "cache-control": "no-store" } });
      }

      if (action === "getLimits") {
        return Response.json({ limits: limits?.list() ?? [] }, { headers: { "cache-control": "no-store" } });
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

      if (action === "listModels") {
        return Response.json(
          { models: agentModels?.list() ?? {}, defaults: agentModels?.defaults() ?? {} },
          { headers: { "cache-control": "no-store" } },
        );
      }

      if (action === "setGoalPlanner" || action === "clearGoalPlanner") {
        const id = z.string().uuid().parse(params.id);
        const choice = action === "setGoalPlanner" ? agentChoice.parse(await readJson(request, 1_024)) : null;

        if (choice) {
          assertEnabled(settings, choice.provider);
        }

        const goal = goals?.get(id);

        if (!goals || !goal) {
          throw new RequestError(404, "not_found", "Goal not found");
        }

        try {
          goals.setPlanner(id, choice);
        } catch (error) {
          if (error instanceof GoalStateError) {
            throw new RequestError(409, "goal_state", error.message);
          }

          throw error;
        }

        log({
          action: "goal.planner_changed",
          summary: choice
            ? `Changed the planner to ${choice.provider}${choice.model ? `, ${choice.model}` : ""} for the goal "${goal.title}"`
            : `The planner of the goal "${goal.title}" now follows the goal's agent`,
          repositoryId: goal.repositoryId,
        });
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }

      if (action === "setJobAgent" || action === "setGoalAgent") {
        const id = z.string().uuid().parse(params.id);
        const choice = agentChoice.parse(await readJson(request, 1_024));
        assertEnabled(settings, choice.provider);
        const named = `${choice.provider}${choice.model ? `, ${choice.model}` : ""}`;

        if (action === "setJobAgent") {
          const job = jobs.get(id);

          if (!job) {
            throw new RequestError(404, "not_found", "Job not found");
          }

          jobs.setAgent(id, choice);
          log({
            action: "job.agent_changed",
            summary: `Changed the agent to ${named}: ${job.title}`,
            jobId: id,
            repositoryId: job.repositoryId,
          });
        } else {
          const goal = goals?.get(id);

          if (!goals || !goal) {
            throw new RequestError(404, "not_found", "Goal not found");
          }

          try {
            goals.setAgent(id, choice);
          } catch (error) {
            if (error instanceof GoalStateError) {
              throw new RequestError(409, "goal_state", error.message);
            }

            throw error;
          }

          log({
            action: "goal.agent_changed",
            summary: `Changed the agent to ${named} for the goal "${goal.title}"`,
            repositoryId: goal.repositoryId,
          });
        }

        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }

      if (action === "setModelDefault") {
        if (!agentModels) {
          throw new RequestError(409, "models_unavailable", "Default models are not available on this server");
        }

        const input = modelDefaultInput.parse(await readJson(request, 1_024));
        agentModels.setDefault(input);
        log({
          action: "settings.models",
          summary: `Set the default for ${input.provider}: ${input.model ?? "agent's model"}, ${input.effort ?? "agent's"} effort`,
        });

        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }

      if (action === "getSettings") {
        return Response.json({ settings: settings.get() }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "updateSettings") {
        const input = settingsUpdateInput.parse(await readJson(request, 8_192));
        const before = settings.get();
        const after = settings.update(input);
        const changes = [
          before.maxConcurrent !== after.maxConcurrent &&
            `jobs at once ${before.maxConcurrent} → ${after.maxConcurrent}`,
          before.enabledProviders.join() !== after.enabledProviders.join() &&
            `agents ${after.enabledProviders.join(", ") || "none"}`,
          before.deliveryMode !== after.deliveryMode && `delivery ${deliveryWords[after.deliveryMode]}`,
          before.maxAttempts !== after.maxAttempts && `attempts ${before.maxAttempts} → ${after.maxAttempts}`,
        ].filter((change): change is string => Boolean(change));

        if (changes.length) {
          log({ action: "settings.changed", summary: `Changed settings: ${changes.join("; ")}` });
        }

        return Response.json(
          { settings: after },
          {
            headers: { "cache-control": "no-store" },
          },
        );
      }

      if (action === "removeRepository") {
        const repository = repositories.find(repositoryInput.parse({ ...params, defaultBranch: "main" }));

        if (!repository) {
          throw new RequestError(404, "not_found", "Repository not found");
        }

        repositories.remove(repository.id);
        log({
          action: "repository.removed",
          summary: `Removed ${repository.owner}/${repository.name}`,
          repositoryId: repository.id,
        });

        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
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

        return Response.json(
          { repository },
          {
            headers: { "cache-control": "no-store" },
          },
        );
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

      if (action === "getJobQuestion") {
        const id = z.string().uuid().parse(params.id);

        if (!jobs.get(id)) {
          throw new RequestError(404, "not_found", "Job not found");
        }

        return Response.json({ question: jobs.question(id) }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "answerJobQuestion") {
        const id = z.string().uuid().parse(params.id);
        const body = z
          .object({ answer: z.string() })
          .strict()
          .parse(await readJson(request, 16_384));

        const question = jobs.answer(id, body.answer);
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

      if (action === "getStorage") {
        if (!storageSize) {
          throw new RequestError(409, "storage_unavailable", "Storage is not available on this server");
        }

        return Response.json(storageSize(), { headers: { "cache-control": "no-store" } });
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

      if (action === "enrollWorker") {
        const input = enrollmentInput.parse(await readJson(request, 8_192));
        const enrollment = workers.issueEnrollment(input);
        log({ action: "worker.enrollment", summary: `Created a sign-up code for worker "${input.name}"` });
        return Response.json(enrollment, {
          status: 201,
          headers: { "cache-control": "no-store" },
        });
      }

      if (action === "listTokens" || action === "setToken" || action === "removeToken") {
        if (!tokens) {
          throw new RequestError(409, "tokens_unavailable", "Tokens are set in this server's environment only");
        }

        if (action === "listTokens") {
          return Response.json({ tokens: tokens.list() }, { headers: { "cache-control": "no-store" } });
        }

        const name = tokenName.parse(params.name);

        if (action === "setToken" && name.startsWith("github_")) {
          throw new RequestError(
            400,
            "invalid_input",
            "Connect GitHub by signing in with it; a token cannot be pasted",
          );
        }

        const token =
          action === "setToken"
            ? tokens.set(
                name,
                z
                  .object({ value: tokenValue })
                  .strict()
                  .parse(await readJson(request, 4_096)).value,
              )
            : tokens.remove(name);
        log({
          action: action === "setToken" ? "token.saved" : "token.removed",
          summary: `${action === "setToken" ? "Saved" : "Removed"} the ${name.replace("_", " ")} token`,
        });

        return Response.json({ token }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "revokeWorker") {
        workers.revoke(z.string().uuid().parse(params.id));
        log({ action: "worker.revoked", summary: "Revoked a worker" });
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }

      const idempotencyKey = z.string().uuid().parse(request.headers.get("idempotency-key"));
      const { environment: environmentInput, ...jobFields } = z
        .record(z.string(), z.unknown())
        .parse(await readJson(request, 512 * 1_024));
      const input = manualJobInput.parse(jobFields);
      assertEnabled(settings, input.provider);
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

      if (error instanceof TokenKeyMissingError) {
        return errorResponse(409, "secrets_not_configured", "Set FACTORY_SECRET_KEY to store tokens", requestId);
      }

      if (error instanceof JobNotFoundError) {
        return errorResponse(404, "not_found", "Job not found", requestId);
      }

      if (error instanceof JobNotDeletableError) {
        return errorResponse(409, "job_not_deletable", error.message, requestId);
      }

      if (error instanceof ScmReadError) {
        const unavailable =
          error.code === "unauthorized"
            ? [
                502,
                "github_unauthorized",
                "GitHub did not accept the factory's access. Sign out and sign in with GitHub again.",
              ]
            : error.code === "not_found"
              ? [404, "github_not_found", "GitHub could not find the repository, or the token cannot read it"]
              : error.code === "rate_limited"
                ? [429, "github_rate_limited", "GitHub is rate limiting requests; try again later"]
                : [502, "github_unavailable", "GitHub could not be read right now"];

        return errorResponse(unavailable[0] as number, unavailable[1] as string, unavailable[2] as string, requestId);
      }

      if (error instanceof DependencyNotFoundError) {
        return errorResponse(404, "dependency_not_found", error.message, requestId);
      }

      if (error instanceof DependencyCycleError) {
        return errorResponse(409, "dependency_cycle", error.message, requestId);
      }

      if (error instanceof RepositoryBusyError) {
        return errorResponse(409, "repository_busy", error.message, requestId);
      }

      if (error instanceof RepositoryRemovedError) {
        return errorResponse(409, "repository_removed", error.message, requestId);
      }

      if (error instanceof NoConflictError) {
        return errorResponse(409, "no_conflict", error.message, requestId);
      }

      if (error instanceof JobNotArchivableError) {
        return errorResponse(409, "not_archivable", error.message, requestId);
      }

      if (error instanceof GoalNotFoundError) {
        return errorResponse(404, "not_found", error.message, requestId);
      }

      if (error instanceof DependenciesLockedError) {
        return errorResponse(409, "dependencies_locked", error.message, requestId);
      }

      if (error instanceof AgentLockedError) {
        return errorResponse(409, "conflict", error.message, requestId);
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
        return errorResponse(409, "retry_limit", `${error.message}. Retry anyway to run it again.`, requestId);
      }

      if (error instanceof ActiveJobAttemptConflictError) {
        return errorResponse(409, "conflict", "An active worker attempt prevents changing this job", requestId);
      }

      if (error instanceof InvalidJobTransitionError) {
        return errorResponse(409, "conflict", "This job cannot be moved to the requested state", requestId);
      }

      if (
        error instanceof RepositoryConflictError ||
        error instanceof SettingsVersionConflictError ||
        isIdempotencyConflict(error)
      ) {
        return errorResponse(409, "conflict", "Request conflicts with existing data", requestId);
      }

      console.error("Admin API request failed", { requestId });
      return errorResponse(500, "internal_error", "Request failed", requestId, action !== "enrollWorker");
    }
  };
}
