import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { mergeWaitMs } from "../delivery/policy.ts";
import { deliveryReport, type StoredDelivery } from "../delivery/report.ts";
import {
  agentChoice,
  canTransition,
  InvalidJobTransitionError,
  type Job,
  type JobEvent,
  type JobInput,
  type JobPage,
  type JobState,
  type JobWaitsFor,
  jobInput,
  jobState,
  type ListJobsInput,
  listJobsInput,
  type ManualJobInput,
  manualJobInput,
  maxDependencies,
} from "../jobs/model.ts";
import type { StoredNote } from "../progress/notes.ts";
import { type ProofSummary, proofRetentionMs } from "../proofs/model.ts";
import { fingerprint, seal } from "../secrets/crypto.ts";
import type { JobEnvironmentInput } from "../secrets/env.ts";
import { inTransaction, openDatabase } from "./database.ts";
import { dependencyUnmet, unmergedPullRequest } from "./dependencies.ts";
import { protectionColumns } from "./protection.ts";
import { assertNotRemoved } from "./repositories.ts";
import { readSettings } from "./settings.ts";
import { placeholders } from "./sql.ts";
import { undeliveredWork } from "./undelivered.ts";

const jobRow = z.object({
  id: z.string(),
  number: z.number().int().nullable().default(null),
  repository_id: z.string(),
  title: z.string(),
  description: z.string(),
  provider: jobInput.shape.provider,
  worker_id: z.string().nullable(),
  change_type: jobInput.shape.changeType,
  model: z.string().nullable(),
  effort: z.string().nullable(),
  state: jobState,
  version: z.number(),
  created_at: z.string(),
  archived: z.number().int().default(0),
});

const jobSnapshot = z
  .object({
    id: z.string(),
    number: z.number().int().optional(),
    repositoryId: z.string(),
    title: z.string(),
    description: z.string(),
    provider: jobInput.shape.provider,
    workerId: z.string().nullable(),
    // Snapshots written before change types existed omit it.
    changeType: jobInput.shape.changeType.optional().default("chore"),
    model: z.string().optional(),
    effort: z.string().optional(),
    state: jobState,
    version: z.number(),
    createdAt: z.string(),
  })
  .strict();

/** Who or what changed a state, when it was not the owner. Kept with the change. */
/** Whether the job's agent gave its place back while its question waits for the owner. */
export function isParked(db: DatabaseSync, jobId: string): boolean {
  return Boolean(
    db
      .prepare(`
      SELECT 1 FROM jobs j JOIN job_events e ON e.job_id = j.id
        AND e.sequence = (SELECT MAX(sequence) FROM job_events WHERE job_id = j.id)
      WHERE j.id = ? AND j.state = 'interrupted' AND json_extract(e.data, '$.step') = 'park_question'
    `)
      .get(jobId),
  );
}

export type ChangeSource = { automatic?: true; by?: "lead"; step?: string };

const requestLifetimeMs = 24 * 60 * 60 * 1000;

type UsageTotals = {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  costKnownRuns: number;
};
const noUsage = (): UsageTotals => ({
  runs: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  costKnownRuns: 0,
});

export type UsageSummary = {
  days: number;
  total: UsageTotals;
  // The part of the total that the lead agent used.
  lead: UsageTotals;
  byDay: Array<UsageTotals & { day: string }>;
};

export class IdempotencyConflictError extends Error {
  constructor() {
    super("Idempotency key was already used with a different manual job");
    this.name = "IdempotencyConflictError";
  }
}

export class JobNotFoundError extends Error {
  constructor() {
    super("Job not found");
    this.name = "JobNotFoundError";
  }
}

export class JobVersionConflictError extends Error {
  constructor() {
    super("Job version conflict");
    this.name = "JobVersionConflictError";
  }
}

export class ActiveJobAttemptConflictError extends Error {
  constructor() {
    super("Active job attempts require a fenced transition");
    this.name = "ActiveJobAttemptConflictError";
  }
}

export class SecretsNotConfiguredError extends Error {
  constructor() {
    super("FACTORY_SECRET_KEY is not set, so environment variables cannot be stored");
    this.name = "SecretsNotConfiguredError";
  }
}

export class DependencyNotFoundError extends Error {
  constructor() {
    super("A job this job should wait for does not exist");
    this.name = "DependencyNotFoundError";
  }
}

export class DependencyCycleError extends Error {
  constructor() {
    super("Jobs cannot wait for each other in a circle");
    this.name = "DependencyCycleError";
  }
}

export class DependenciesLockedError extends Error {
  constructor() {
    super("What a job waits for can only change while the job is queued");
    this.name = "DependenciesLockedError";
  }
}

export class NoOpenQuestionError extends Error {
  constructor() {
    super("The job is not waiting for an answer");
    this.name = "NoOpenQuestionError";
  }
}

export type StoredQuestion = {
  id: number;
  generation: number;
  question: string;
  // Variable names the agent asks to be given; empty for a plain question.
  secrets: string[];
  askedAt: number;
  answer: string | null;
  answeredAt: number | null;
  // The lead agent answered it, not the owner.
  byLead?: true;
};

export class RetryLimitError extends Error {
  readonly attempts: number;
  readonly maxAttempts: number;

  constructor(attempts: number, maxAttempts: number) {
    super(`This job has used ${attempts} of ${maxAttempts} attempts`);
    this.name = "RetryLimitError";
    this.attempts = attempts;
    this.maxAttempts = maxAttempts;
  }
}

export type ReviewNote = {
  id: number;
  generation: number;
  kind: "unsure" | "rework";
  text: string;
  createdAt: number;
  // Feedback the lead agent wrote, not the owner.
  byLead?: true;
};

export type LatestJobAttempt = {
  workerId: string;
  generation: number;
};

const ownerTransitions: Partial<Record<JobState, readonly JobState[]>> = {
  queued: ["stopped"],
  ready: ["done", "stopped"],
  failed: ["queued"],
  stopped: ["queued"],
  interrupted: ["queued"],
};

/** States a job can be put away in: it is finished, one way or another. */
export const archivableStates = ["done", "failed", "stopped", "interrupted"] as const;

export class JobNotArchivableError extends Error {
  constructor() {
    super("Only finished jobs and goals can be archived");
    this.name = "JobNotArchivableError";
  }
}

export class NoConflictError extends Error {
  constructor() {
    super("This job's pull request has no conflicts to fix");
    this.name = "NoConflictError";
  }
}

export function toJob(value: unknown): Job {
  const row = jobRow.parse(value);

  return {
    id: row.id,
    ...(row.number === null ? {} : { number: row.number }),
    repositoryId: row.repository_id,
    title: row.title,
    description: row.description,
    provider: row.provider,
    workerId: row.worker_id,
    changeType: row.change_type,
    ...(row.model ? { model: row.model } : {}),
    ...(row.effort ? { effort: row.effort } : {}),
    ...(row.archived ? { archived: true } : {}),
    state: row.state,
    version: row.version,
    createdAt: row.created_at,
  };
}

export class JobNotDeletableError extends Error {
  constructor() {
    super("Only a job that is on hold and has never run can be deleted");
    this.name = "JobNotDeletableError";
  }
}

export class AgentLockedError extends Error {
  constructor() {
    super("The agent can only be changed while the job is not running and not done");
    this.name = "AgentLockedError";
  }
}

/** The checks and removal behind `JobStore.delete`. Call it inside a transaction. */
export function deleteHeldJob(db: DatabaseSync, id: string): void {
  if (
    !db
      .prepare(`
    SELECT 1 FROM jobs WHERE id = ? AND state = 'queued' AND held = 1
      AND NOT EXISTS (SELECT 1 FROM job_attempts WHERE job_id = jobs.id)
  `)
      .get(id)
  ) {
    throw new JobNotDeletableError();
  }

  db.prepare(`
    UPDATE jobs SET held = 1 WHERE state = 'queued'
      AND id IN (SELECT job_id FROM job_dependencies WHERE depends_on_job_id = ?)
  `).run(id);
  db.prepare("DELETE FROM job_dependencies WHERE job_id = ? OR depends_on_job_id = ?").run(id, id);
  db.prepare("UPDATE decisions SET job_id = NULL WHERE job_id = ?").run(id);

  db.prepare("DELETE FROM job_issues WHERE job_id = ?").run(id);
  // An issue another job still covers keeps pointing at one of them; otherwise it can be imported again.
  db.prepare(`
    UPDATE external_issues SET job_id = COALESCE((
      SELECT other.job_id FROM job_issues other JOIN jobs ON jobs.id = other.job_id
      WHERE other.number = CAST(external_issues.external_id AS INTEGER)
        AND jobs.repository_id = external_issues.repository_id
      ORDER BY jobs.number LIMIT 1
    ), job_id)
    WHERE job_id = ?
  `).run(id);

  for (const table of ["external_issues", "manual_job_requests", "job_environment", "job_notes", "job_events"]) {
    db.prepare(`DELETE FROM ${table} WHERE job_id = ?`).run(id);
  }

  db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
}

export type PendingMerge = {
  jobId: string;
  generation: number;
  owner: string;
  name: string;
  number: number;
  headSha: string;
  until: number;
  // A person asked for this merge, and when the work was delivered.
  approved: boolean;
  // They said to merge it although these checks failed, or none ran. Null otherwise.
  unchecked: string[] | null;
  deliveredAt: number;
  repositoryId: string;
  title: string;
  changeType: Job["changeType"];
};

export class JobStore {
  private readonly db: DatabaseSync;
  private readonly secretKey: Buffer | undefined;

  /** With an open connection instead of a path, its changes are part of the caller's transaction. */
  constructor(source: string | DatabaseSync, options: { secretKey?: Buffer } = {}) {
    this.db = typeof source === "string" ? openDatabase(source) : source;
    this.secretKey = options.secretKey;
  }

  create(input: JobInput): { job: Job; imported: boolean } {
    const data = jobInput.parse(input);

    return this.transaction(() => this.createInside(data));
  }

  /**
   * Bind a UUID to a normalized manual job for 24 hours, returning the original
   * creation snapshot on replay. A different payload raises IdempotencyConflictError.
   */
  createIdempotent(
    input: ManualJobInput,
    requestId: string,
    environment: JobEnvironmentInput = [],
  ): { job: Job; created: boolean } {
    const data = manualJobInput.parse(input);

    if (environment.length && !this.secretKey) {
      throw new SecretsNotConfiguredError();
    }

    const key = z.string().uuid().parse(requestId).toLowerCase();
    const payload = JSON.stringify({
      repositoryId: data.repositoryId,
      title: data.title,
      description: data.description,
      provider: data.provider,
      workerId: data.workerId,
      changeType: data.changeType,
      // Left out when empty, so a request made before dependencies existed still replays.
      ...(data.dependsOn.length ? { dependsOn: [...data.dependsOn].sort() } : {}),
      ...(data.held ? { held: true } : {}),
      ...(data.slackSummary ? { slackSummary: data.slackSummary } : {}),
      ...(data.model ? { model: data.model } : {}),
      ...(data.effort ? { effort: data.effort } : {}),
      // A keyed fingerprint, so a replay with different variables conflicts without storing any value.
      ...(environment.length && this.secretKey
        ? {
            environment: fingerprint(
              this.secretKey,
              JSON.stringify(
                [...environment]
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .map((entry) =>
                    entry.hosts
                      ? [entry.name, entry.value, entry.hosts, entry.inBody === true]
                      : [entry.name, entry.value],
                  ),
              ),
            ),
          }
        : {}),
    });

    return this.transaction(() => {
      const now = Date.now();
      this.db.prepare("DELETE FROM manual_job_requests WHERE expires_at <= ?").run(now);
      const existing = this.db
        .prepare("SELECT payload, job_snapshot FROM manual_job_requests WHERE request_id = ?")
        .get(key);

      if (existing) {
        const row = z.object({ payload: z.string(), job_snapshot: z.string() }).parse(existing);
        if (row.payload !== payload) {
          throw new IdempotencyConflictError();
        }

        return { job: jobSnapshot.parse(JSON.parse(row.job_snapshot)), created: false };
      }

      const { job } = this.createInside(data);
      this.storeEnvironment(job.id, environment, now);
      this.db
        .prepare(`
        INSERT INTO manual_job_requests (request_id, payload, job_id, job_snapshot, expires_at)
        VALUES (?, ?, ?, ?, ?)
      `)
        .run(key, payload, job.id, JSON.stringify(job), now + requestLifetimeMs);

      return { job, created: true };
    });
  }

  /** Replaces a job's variables. Not allowed while a worker holds the job. */
  /**
   * Gives a job that is not running another agent or model, for its next attempt. The version stays as it is,
   * because it counts state changes.
   */
  setAgent(id: string, input: z.input<typeof agentChoice>): void {
    const choice = agentChoice.parse(input);

    this.transaction(() => {
      const job = this.get(id);

      if (!job) {
        throw new JobNotFoundError();
      }

      if (!["queued", "ready", "failed", "stopped", "interrupted"].includes(job.state)) {
        throw new AgentLockedError();
      }

      this.db
        .prepare("UPDATE jobs SET provider = ?, model = ?, effort = ? WHERE id = ?")
        .run(choice.provider, choice.model ?? null, choice.effort ?? null, id);
    });
  }

  setEnvironment(id: string, environment: JobEnvironmentInput): string[] {
    if (environment.length && !this.secretKey) {
      throw new SecretsNotConfiguredError();
    }

    return this.transaction(() => {
      if (!this.get(id)) {
        throw new JobNotFoundError();
      }

      const active = this.db
        .prepare(`
        SELECT id FROM job_attempts
        WHERE job_id = ? AND state IN ('claimed', 'working', 'waiting', 'verifying') LIMIT 1
      `)
        .get(id);

      if (active) {
        throw new ActiveJobAttemptConflictError();
      }

      this.db.prepare("DELETE FROM job_environment WHERE job_id = ?").run(id);
      this.storeEnvironment(id, environment, Date.now());

      return this.environmentNames(id);
    });
  }

  /** Names only. Values can be read by the claiming worker and by nothing else. */
  environmentNames(id: string): string[] {
    return this.db
      .prepare("SELECT name FROM job_environment WHERE job_id = ? ORDER BY name")
      .all(id)
      .map((row) => z.object({ name: z.string() }).parse(row).name);
  }

  private storeEnvironment(jobId: string, environment: JobEnvironmentInput, now: number): void {
    for (const entry of environment) {
      this.db
        .prepare(
          "INSERT INTO job_environment (job_id, name, sealed, created_at, hosts, in_body) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          jobId,
          entry.name,
          seal(this.secretKey!, entry.value, `${jobId}:${entry.name}`),
          now,
          ...protectionColumns(entry.hosts ? { hosts: entry.hosts, inBody: entry.inBody === true } : null),
        );
    }
  }

  private createInside(data: z.output<typeof jobInput>): { job: Job; imported: boolean } {
    if (data.externalIssue) {
      const existing = this.db
        .prepare(`
        SELECT jobs.* FROM jobs JOIN external_issues ON external_issues.job_id = jobs.id
        WHERE external_issues.repository_id = ? AND external_issues.provider = ? AND external_issues.external_id = ?
      `)
        .get(data.repositoryId, data.externalIssue.provider, data.externalIssue.id);

      if (existing) {
        return { job: toJob(existing), imported: false };
      }
    }

    const job: Job = {
      id: randomUUID(),
      repositoryId: data.repositoryId,
      title: data.title,
      description: data.description,
      provider: data.provider,
      workerId: data.workerId,
      changeType: data.changeType,
      ...(data.model ? { model: data.model } : {}),
      ...(data.effort ? { effort: data.effort } : {}),
      state: "queued",
      version: 1,
      createdAt: new Date().toISOString(),
    };

    assertNotRemoved(this.db, data.repositoryId);
    this.db
      .prepare(`
      INSERT INTO jobs (
        id, repository_id, title, description, provider, worker_id, change_type, state, version, created_at, held,
        model, effort, slack_summary
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
      .run(
        job.id,
        job.repositoryId,
        job.title,
        job.description,
        job.provider,
        job.workerId,
        job.changeType,
        job.state,
        job.version,
        job.createdAt,
        data.held ? 1 : 0,
        job.model ?? null,
        job.effort ?? null,
        data.slackSummary || null,
      );

    if (data.externalIssue) {
      this.db
        .prepare(`
        INSERT INTO external_issues (repository_id, provider, external_id, url, job_id)
        VALUES (?, ?, ?, ?, ?)
      `)
        .run(job.repositoryId, data.externalIssue.provider, data.externalIssue.id, data.externalIssue.url, job.id);

      if (/^[1-9]\d{0,14}$/.test(data.externalIssue.id)) {
        this.db
          .prepare("INSERT INTO job_issues (job_id, number, closes) VALUES (?, ?, 1)")
          .run(job.id, Number(data.externalIssue.id));
      }
    }

    job.number = z
      .object({ number: z.number().int() })
      .parse(this.db.prepare("SELECT number FROM jobs WHERE id = ?").get(job.id)).number;

    // A new job has no dependents, so it cannot close a circle.
    this.insertDependencies(job.id, data.dependsOn);

    this.db
      .prepare(`
      INSERT INTO job_events (job_id, sequence, type, data, created_at)
      VALUES (?, 1, 'created', 'null', ?)
    `)
      .run(job.id, job.createdAt);

    return { job, imported: Boolean(data.externalIssue) };
  }

  private insertDependencies(jobId: string, dependsOn: readonly string[]): void {
    for (const dependencyId of dependsOn) {
      if (!this.db.prepare("SELECT 1 FROM jobs WHERE id = ?").get(dependencyId)) {
        throw new DependencyNotFoundError();
      }

      this.db
        .prepare("INSERT INTO job_dependencies (job_id, depends_on_job_id) VALUES (?, ?)")
        .run(jobId, dependencyId);
    }
  }

  /** True when `from` waits, directly or through other jobs, for `target`. */
  private waitsTransitivelyFor(from: string, target: string): boolean {
    const seen = new Set<string>();
    const pending = [from];

    while (pending.length) {
      const current = pending.pop()!;

      if (current === target) {
        return true;
      }

      if (seen.has(current)) {
        continue;
      }

      seen.add(current);
      const rows = this.db.prepare("SELECT depends_on_job_id FROM job_dependencies WHERE job_id = ?").all(current);

      for (const row of rows) {
        pending.push(z.object({ depends_on_job_id: z.string() }).parse(row).depends_on_job_id);
      }
    }

    return false;
  }

  /** Every job this one waits for, done or not. */
  dependencyIds(id: string): string[] {
    return this.db
      .prepare(`
      SELECT depends_on_job_id FROM job_dependencies WHERE job_id = ? ORDER BY depends_on_job_id
    `)
      .all(id)
      .map((row) => z.object({ depends_on_job_id: z.string() }).parse(row).depends_on_job_id);
  }

  /**
   * Replace what a queued job waits for. Rejects a missing job, a job that is not queued,
   * and a list that would make jobs wait for each other in a circle.
   */
  setDependencies(id: string, dependsOn: readonly string[]): string[] {
    const ids = z
      .array(z.string().uuid())
      .max(maxDependencies)
      .refine((value) => new Set(value).size === value.length)
      .parse(dependsOn);

    return this.transaction(() => {
      const current = this.get(id);

      if (!current) {
        throw new JobNotFoundError();
      }

      if (current.state !== "queued") {
        throw new DependenciesLockedError();
      }

      for (const dependencyId of ids) {
        if (!this.db.prepare("SELECT 1 FROM jobs WHERE id = ?").get(dependencyId)) {
          throw new DependencyNotFoundError();
        }

        if (this.waitsTransitivelyFor(dependencyId, id)) {
          throw new DependencyCycleError();
        }
      }

      this.db.prepare("DELETE FROM job_dependencies WHERE job_id = ?").run(id);
      this.insertDependencies(id, ids);

      return this.dependencyIds(id);
    });
  }

  /** Stop a queued job waiting for one other job, keeping the rest of its list. */
  dropDependency(id: string, dependencyId: string): void {
    this.transaction(() => {
      const current = this.get(z.string().uuid().parse(id));

      if (!current) {
        throw new JobNotFoundError();
      }

      if (current.state !== "queued") {
        throw new DependenciesLockedError();
      }

      const result = this.db
        .prepare("DELETE FROM job_dependencies WHERE job_id = ? AND depends_on_job_id = ?")
        .run(id, z.string().uuid().parse(dependencyId));

      if (!result.changes) {
        throw new DependencyNotFoundError();
      }
    });
  }

  /** Put a finished job away, or bring it back. Nothing is deleted. */
  setArchived(id: string, archived: boolean): void {
    this.transaction(() => {
      const current = this.get(z.string().uuid().parse(id));

      if (!current) {
        throw new JobNotFoundError();
      }

      if (archived && !(archivableStates as readonly string[]).includes(current.state)) {
        throw new JobNotArchivableError();
      }

      this.db.prepare("UPDATE jobs SET archived = ? WHERE id = ?").run(archived ? 1 : 0, id);
    });
  }

  /** Put away every done job, of one repository or all. Returns how many. */
  archiveDone(repositoryId?: string): number {
    const result = this.db
      .prepare(`
      UPDATE jobs SET archived = 1 WHERE state = 'done' AND archived = 0 ${repositoryId ? "AND repository_id = ?" : ""}
    `)
      .run(...(repositoryId ? [repositoryId] : []));

    return Number(result.changes);
  }

  /**
   * Removes a job that is still on hold and has never run. Jobs that waited for it stop waiting and are put on hold,
   * so none of them starts without the work it expected.
   */
  delete(id: string): void {
    this.transaction(() => {
      if (!this.get(id)) {
        throw new JobNotFoundError();
      }

      deleteHeldJob(this.db, id);
    });
  }

  /** Which of these jobs a person has not released yet. */
  heldIds(ids: readonly string[]): Set<string> {
    if (ids.length === 0) {
      return new Set();
    }

    const marks = placeholders(ids);

    return new Set(
      this.db
        .prepare(`SELECT id FROM jobs WHERE held = 1 AND id IN (${marks})`)
        .all(...ids)
        .map((row) => z.object({ id: z.string() }).parse(row).id),
    );
  }

  /** Lets workers claim a held job. Releasing a job that is not held does nothing. */
  release(id: string): boolean {
    return this.transaction(() => {
      if (!this.get(id)) {
        throw new JobNotFoundError();
      }

      return this.db.prepare("UPDATE jobs SET held = 0 WHERE id = ? AND held = 1").run(id).changes > 0;
    });
  }

  /** The job already made for each of these issues of a repository, keyed by issue ID. */
  jobsForIssues(repositoryId: string, provider: "github", issueIds: readonly string[]): Map<string, string> {
    const result = new Map<string, string>();

    if (issueIds.length === 0) {
      return result;
    }

    const marks = placeholders(issueIds);
    const rows = this.db
      .prepare(`
      SELECT external_id, job_id FROM external_issues
      WHERE repository_id = ? AND provider = ? AND external_id IN (${marks})
    `)
      .all(repositoryId, provider, ...issueIds);

    for (const row of rows) {
      const parsed = z.object({ external_id: z.string(), job_id: z.string() }).parse(row);
      result.set(parsed.external_id, parsed.job_id);
    }

    return result;
  }

  /** For each job, the jobs it is still waiting for: unfinished ones, and finished ones not merged yet. */
  waitsFor(ids: readonly string[]): Map<string, JobWaitsFor[]> {
    const result = new Map<string, JobWaitsFor[]>();

    if (ids.length === 0) {
      return result;
    }

    const marks = placeholders(ids);
    const rows = this.db
      .prepare(`
      SELECT d.job_id AS job_id, dep.id AS id, dep.number AS number, dep.title AS title, dep.state AS state,
        CASE WHEN dep.state = 'done' THEN ${unmergedPullRequest} END AS pull_request,
        (SELECT closed FROM job_deliveries WHERE job_id = dep.id ORDER BY generation DESC LIMIT 1) AS closed
      FROM job_dependencies d JOIN jobs dep ON dep.id = d.depends_on_job_id
      WHERE d.job_id IN (${marks}) AND ${dependencyUnmet}
      ORDER BY dep.created_at, dep.rowid
    `)
      .all(...ids);

    for (const row of rows) {
      const parsed = z
        .object({
          job_id: z.string(),
          id: z.string(),
          number: z.number().int(),
          title: z.string(),
          state: jobState,
          pull_request: z.number().int().nullable(),
          closed: z.number().int().nullable(),
        })
        .parse(row);
      const list = result.get(parsed.job_id) ?? [];
      list.push({
        id: parsed.id,
        number: parsed.number,
        title: parsed.title,
        state: parsed.state,
        ...(parsed.pull_request === null ? {} : { unmergedPullRequest: parsed.pull_request }),
        ...(parsed.pull_request !== null && parsed.closed ? { pullRequestClosed: true } : {}),
      });
      result.set(parsed.job_id, list);
    }

    return result;
  }

  /** Pull requests that a queued job is waiting to see merged. */
  unmergedDependencies(): { jobId: string; generation: number; owner: string; name: string; number: number }[] {
    const rows = this.db
      .prepare(`
      SELECT DISTINCT dep.id AS jobId, delivery.generation, repository.owner, repository.name,
        delivery.pull_request_number AS number
      FROM job_dependencies d
      JOIN jobs waiting ON waiting.id = d.job_id AND waiting.state = 'queued'
      JOIN jobs dep ON dep.id = d.depends_on_job_id AND dep.state = 'done'
      JOIN repositories repository ON repository.id = dep.repository_id
      JOIN job_deliveries delivery ON delivery.job_id = dep.id
        AND delivery.generation = (SELECT MAX(generation) FROM job_deliveries WHERE job_id = dep.id)
      WHERE delivery.pull_request_number = ${unmergedPullRequest}
      LIMIT 50
    `)
      .all();

    return rows.map((row) =>
      z
        .object({
          jobId: z.string(),
          generation: z.number().int(),
          owner: z.string(),
          name: z.string(),
          number: z.number().int(),
        })
        .parse(row),
    );
  }

  /** A job the server was waiting to merge is done once merged: merging was the review. */
  markMerged(jobId: string, generation: number, detail = "Pull request merged."): void {
    this.transaction(() => {
      const pending = this.mergeIsPending(jobId, generation);

      this.db
        .prepare(`
        UPDATE job_deliveries SET status = 'merged', detail = ?, merge_until = NULL
        WHERE job_id = ? AND generation = ? AND status IN ('pull_request_open', 'not_merged')
      `)
        .run(detail, jobId, generation);
      const job = pending ? this.get(jobId) : null;

      if (job?.state === "ready") {
        this.updateStateInside(job, "done", { automatic: true });
      }
    });
  }

  /** Whether approving this job would have the factory merge its pull request. */
  mergeable(id: string): boolean {
    return Boolean(this.approvable(id));
  }

  /**
   * A person approves the work in Review: its pull request is merged once the checks pass, and the job is then done.
   * This is their own decision, so it applies whatever the delivery mode. The lead agent's decision is not marked as
   * approved by a person, so a pull request without checks is not merged on it.
   */
  approveMerge(id: string, expectedVersion: number, options: { by?: "lead"; unchecked?: string[] } = {}): Job {
    z.number().int().min(1).parse(expectedVersion);

    return this.transaction(() => {
      const current = this.get(id);

      if (!current) {
        throw new JobNotFoundError();
      }

      if (current.version !== expectedVersion) {
        throw new JobVersionConflictError();
      }

      const generation = this.approvable(id);

      if (!generation) {
        throw new InvalidJobTransitionError(current.state, "done");
      }

      this.db
        .prepare(`
        UPDATE job_deliveries SET status = 'pull_request_open', approved = ?, lead_merge = ?, unchecked = ?,
          merge_until = ?, detail = ?
        WHERE job_id = ? AND generation = ?
      `)
        .run(
          options.by ? 0 : 1,
          options.by ? 1 : 0,
          options.unchecked ? JSON.stringify(options.unchecked) : null,
          Date.now() + mergeWaitMs,
          options.unchecked
            ? "Approved although its checks did not pass, as you said."
            : "Approved. It merges once its checks pass.",
          id,
          generation,
        );
      this.db.prepare("UPDATE jobs SET version = version + 1 WHERE id = ?").run(id);

      return this.get(id)!;
    });
  }

  /** The attempt whose pull request holds the job's latest work and is not already being merged. */
  private approvable(id: string): number | undefined {
    const row = this.db
      .prepare(`
      SELECT delivery.generation FROM jobs j
      JOIN repositories repository ON repository.id = j.repository_id AND repository.provider = 'github'
      JOIN job_deliveries delivery ON delivery.job_id = j.id
        AND delivery.generation = (SELECT MAX(generation) FROM job_attempts WHERE job_id = j.id)
      WHERE j.id = ? AND j.state = 'ready' AND j.archived = 0
        AND delivery.status IN ('pull_request_open', 'not_merged') AND delivery.merge_until IS NULL
        AND delivery.pull_request_number IS NOT NULL AND delivery.head_sha IS NOT NULL
        AND COALESCE(delivery.closed, 0) = 0
    `)
      .get(id);

    return row ? Number(row.generation) : undefined;
  }

  /** Pull requests the server is to merge once their checks pass. */
  pendingMerges(): PendingMerge[] {
    const rows = this.db
      .prepare(`
      SELECT j.id AS jobId, delivery.generation, repository.owner, repository.name,
        delivery.pull_request_number AS number, delivery.head_sha AS headSha, delivery.merge_until AS until,
        delivery.approved, delivery.unchecked, delivery.created_at AS deliveredAt
      FROM job_deliveries delivery
      JOIN jobs j ON j.id = delivery.job_id
      JOIN repositories repository ON repository.id = j.repository_id AND repository.provider = 'github'
      WHERE delivery.merge_until IS NOT NULL AND delivery.status = 'pull_request_open'
        AND delivery.pull_request_number IS NOT NULL AND delivery.head_sha IS NOT NULL
      ORDER BY delivery.merge_until
      LIMIT 50
    `)
      .all();

    return rows.flatMap((row) => {
      const found = z
        .object({
          jobId: z.string(),
          generation: z.number().int(),
          owner: z.string(),
          name: z.string(),
          number: z.number().int(),
          headSha: z.string(),
          until: z.number().int(),
          approved: z.number().int().transform(Boolean),
          unchecked: z
            .string()
            .nullable()
            .transform((text) => (text === null ? null : z.array(z.string()).parse(JSON.parse(text)))),
          deliveredAt: z.number().int(),
        })
        .parse(row);
      const job = this.get(found.jobId);

      return job ? [{ ...found, repositoryId: job.repositoryId, title: job.title, changeType: job.changeType }] : [];
    });
  }

  /** Which of these jobs have a pull request that merges by itself once its checks pass. */
  awaitingMerge(ids: readonly string[]): Set<string> {
    if (ids.length === 0) {
      return new Set();
    }

    const rows = this.db
      .prepare(`
      SELECT job_id AS id FROM job_deliveries
      WHERE job_id IN (${placeholders(ids)}) AND merge_until IS NOT NULL
    `)
      .all(...ids);

    return new Set(rows.map((row) => z.object({ id: z.string() }).parse(row).id));
  }

  mergeIsPending(jobId: string, generation: number): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM job_deliveries WHERE job_id = ? AND generation = ? AND merge_until IS NOT NULL")
        .get(jobId, generation),
    );
  }

  /**
   * The server stops trying: the pull request stays open and the job is in Review, coming back there when it was
   * already marked done, so it can be approved again or sent back.
   */
  giveUpMerge(jobId: string, generation: number, reason: string, conflicting = false): void {
    this.transaction(() => {
      if (conflicting) {
        this.markConflicting(jobId, generation, true);
      } else {
        // The lead's approval did not lead to a merge. Two of those and the owner is asked.
        this.db
          .prepare(`
          UPDATE lead_runs SET action = 'merge_gave_up' WHERE id = (
            SELECT id FROM lead_runs WHERE subject_job_id = ? AND action = 'merge' AND state = 'applied'
            ORDER BY created_at DESC, rowid DESC LIMIT 1
          ) AND EXISTS (
            SELECT 1 FROM job_deliveries
            WHERE job_id = ? AND generation = ? AND lead_merge = 1 AND merge_until IS NOT NULL
          )
        `)
          .run(jobId, jobId, generation);
      }

      const update = this.db
        .prepare(`
        UPDATE job_deliveries SET status = 'not_merged', detail = ?, merge_until = NULL
        WHERE job_id = ? AND generation = ? AND merge_until IS NOT NULL
      `)
        .run(`Pull request opened, not merged: ${reason}`.slice(0, 4_000), jobId, generation);
      const job = Number(update.changes) ? this.get(jobId) : null;

      if (job?.state === "done") {
        this.updateStateInside(job, "ready", { automatic: true });
      } else if (job) {
        // Open screens read the job again only when its version moves.
        this.db.prepare("UPDATE jobs SET version = version + 1 WHERE id = ?").run(jobId);
      }
    });
  }

  /** The latest pull requests of jobs in Review or Done that are neither merged nor archived, plus any waited for. */
  openPullRequests(): { jobId: string; generation: number; owner: string; name: string; number: number }[] {
    const rows = this.db
      .prepare(`
      SELECT j.id AS jobId, delivery.generation, repository.owner, repository.name,
        delivery.pull_request_number AS number
      FROM jobs j
      JOIN repositories repository ON repository.id = j.repository_id AND repository.provider = 'github'
      JOIN job_deliveries delivery ON delivery.job_id = j.id
        AND delivery.generation = (SELECT MAX(generation) FROM job_deliveries WHERE job_id = j.id)
      WHERE j.state IN ('ready', 'done') AND j.archived = 0
        AND delivery.status IN ('pull_request_open', 'not_merged') AND delivery.pull_request_number IS NOT NULL
      ORDER BY delivery.created_at DESC
      LIMIT 100
    `)
      .all();
    const found = rows.map((row) =>
      z
        .object({
          jobId: z.string(),
          generation: z.number().int(),
          owner: z.string(),
          name: z.string(),
          number: z.number().int(),
        })
        .parse(row),
    );
    const listed = new Set(found.map((item) => item.jobId));

    return [...found, ...this.unmergedDependencies().filter((item) => !listed.has(item.jobId))];
  }

  markConflicting(jobId: string, generation: number, conflicting: boolean): void {
    this.db
      .prepare("UPDATE job_deliveries SET conflicting = ? WHERE job_id = ? AND generation = ?")
      .run(conflicting ? 1 : 0, jobId, generation);
  }

  /** For each of these jobs in Review or Done whose pull request conflicts, the pull request number. */
  conflicting(ids: readonly string[]): Map<string, number> {
    if (ids.length === 0) {
      return new Map();
    }

    const rows = this.db
      .prepare(`
      SELECT j.id, delivery.pull_request_number AS number
      FROM jobs j
      JOIN job_deliveries delivery ON delivery.job_id = j.id
        AND delivery.generation = (SELECT MAX(generation) FROM job_deliveries WHERE job_id = j.id)
      WHERE j.id IN (${placeholders(ids)}) AND j.state IN ('ready', 'done')
        AND delivery.status IN ('pull_request_open', 'not_merged') AND delivery.conflicting = 1 AND delivery.closed = 0
    `)
      .all(...ids);

    return new Map(
      rows.map((row) => {
        const value = z.object({ id: z.string(), number: z.number().int() }).parse(row);
        return [value.id, value.number];
      }),
    );
  }

  /** Queue the job again to have its pull request's conflicts resolved on the same branch. */
  fixConflicts(id: string, expectedVersion: number, options: { step?: true } = {}): Job {
    z.number().int().min(1).parse(expectedVersion);

    return this.transaction(() => {
      const current = this.get(z.string().uuid().parse(id));

      if (!current) {
        throw new JobNotFoundError();
      }

      if (current.version !== expectedVersion) {
        throw new JobVersionConflictError();
      }

      if (!this.conflicting([id]).has(id)) {
        throw new NoConflictError();
      }

      this.db
        .prepare(`
        INSERT OR REPLACE INTO conflict_fixes (job_id, branch, pull_request_url, pull_request_number)
        SELECT job_id, branch, pull_request_url, pull_request_number FROM job_deliveries
        WHERE job_id = ? ORDER BY generation DESC LIMIT 1
      `)
        .run(id);

      return this.updateStateInside(current, "queued", options.step ? { step: "fix_conflict" } : {});
    });
  }

  markClosed(jobId: string, generation: number, closed: boolean): void {
    this.db
      .prepare("UPDATE job_deliveries SET closed = ? WHERE job_id = ? AND generation = ?")
      .run(closed ? 1 : 0, jobId, generation);
  }

  get(id: string): Job | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);

    return row ? toJob(row) : null;
  }

  latestAttempt(id: string): LatestJobAttempt | null {
    const row = this.db
      .prepare(`
      SELECT worker_id, generation FROM job_attempts
      WHERE job_id = ? ORDER BY generation DESC LIMIT 1
    `)
      .get(id);

    if (!row) {
      return null;
    }

    const attempt = z
      .object({
        worker_id: z.string(),
        generation: z.number().int().positive().safe(),
      })
      .parse(row);
    return { workerId: attempt.worker_id, generation: attempt.generation };
  }

  /** Delivery records for a job, newest attempt first. */
  /** The agent's latest question, answered or not, or null if it never asked one. */
  question(jobId: string): StoredQuestion | null {
    const row = this.db
      .prepare(`
      SELECT id, generation, question, asked_at, answer, answered_at, secrets, by_lead FROM job_questions
      WHERE job_id = ? ORDER BY id DESC LIMIT 1
    `)
      .get(jobId);

    if (!row) {
      return null;
    }

    const value = z
      .object({
        id: z.number().int(),
        generation: z.number().int(),
        question: z.string(),
        asked_at: z.number().int(),
        answer: z.string().nullable(),
        answered_at: z.number().int().nullable(),
        secrets: z.string().nullable(),
        by_lead: z.number().int(),
      })
      .parse(row);

    return {
      id: value.id,
      generation: value.generation,
      question: value.question,
      secrets: value.secrets ? z.array(z.string()).parse(JSON.parse(value.secrets)) : [],
      askedAt: value.asked_at,
      answer: value.answer,
      answeredAt: value.answered_at,
      ...(value.by_lead ? { byLead: true as const } : {}),
    };
  }

  /** Whether an agent's question is open: the agent waits for it, or gave its place back meanwhile. */
  awaitsAnswer(jobId: string): boolean {
    const state = this.get(jobId)?.state;

    return (state === "waiting" || isParked(this.db, jobId)) && this.question(jobId)?.answer === null;
  }

  /** The jobs of these whose agent gave its place back while its question waits. */
  parkedIds(ids: readonly string[]): Set<string> {
    return new Set(ids.filter((id) => isParked(this.db, id)));
  }

  /** When each of these jobs last changed state or had a progress note. */
  updatedTimes(ids: readonly string[]): Map<string, string> {
    if (ids.length === 0) {
      return new Map();
    }

    return new Map(
      this.db
        .prepare(`
        SELECT j.id, COALESCE((SELECT MAX(created_at) FROM job_events WHERE job_id = j.id), j.created_at) AS event,
          (SELECT MAX(created_at) FROM job_notes WHERE job_id = j.id) AS note
        FROM jobs j WHERE j.id IN (${placeholders(ids)})
      `)
        .all(...ids)
        .map((value) => {
          const row = z.object({ id: z.string(), event: z.string(), note: z.number().nullable() }).parse(value);
          const later = row.note !== null && row.note > Date.parse(row.event);

          return [row.id, later ? new Date(row.note!).toISOString() : row.event];
        }),
    );
  }

  /** The jobs of these the lead agent has a run open for: waiting for its turn, or already going. */
  leadActivity(ids: readonly string[]): Map<string, "queued" | "running"> {
    if (ids.length === 0) {
      return new Map();
    }

    return new Map(
      this.db
        .prepare(`
        SELECT l.subject_job_id AS id, l.state = 'queued' AND j.state = 'queued' AS waiting
        FROM lead_runs l JOIN jobs j ON j.id = l.job_id
        WHERE l.state IN ('queued', 'reported') AND l.subject_job_id IN (${placeholders(ids)})
      `)
        .all(...ids)
        .map((value) => {
          const row = z.object({ id: z.string(), waiting: z.number() }).parse(value);

          return [row.id, row.waiting ? "queued" : "running"];
        }),
    );
  }

  /** The jobs of these that wait for the lead agent and not for the owner. */
  withLeadIds(ids: readonly string[]): Set<string> {
    if (ids.length === 0) {
      return new Set();
    }

    return new Set(
      this.db
        .prepare(`
        SELECT j.id FROM jobs j JOIN repositories r ON r.id = j.repository_id AND r.lead_enabled = 1 AND r.removed = 0
        LEFT JOIN goals g ON g.planner_job_id = j.id
        WHERE j.id IN (${placeholders(ids)}) AND j.lead = 0 AND j.archived = 0 AND j.held = 0
          AND j.state IN ('ready', 'waiting', 'failed', 'interrupted')
          AND NOT EXISTS (SELECT 1 FROM lead_settings WHERE paused = 1)
          AND NOT EXISTS (
            SELECT 1 FROM lead_items i
            WHERE i.state = 'open' AND (i.subject_job_id = j.id OR i.subject_goal_id = g.id)
          )
      `)
        .all(...ids)
        .map((row) => z.object({ id: z.string() }).parse(row).id),
    );
  }

  /**
   * Records the answer to the open question. An agent that still waits is given it; a job whose agent gave its place
   * back is queued again, and the next attempt is told both.
   */
  answer(jobId: string, text: string, options: { by?: "lead" } = {}): StoredQuestion {
    const answer = z.string().trim().min(1).max(4_000).parse(text);

    return this.transaction(() => {
      const job = this.get(jobId);

      if (!job) {
        throw new JobNotFoundError();
      }

      const open = this.question(jobId);

      if (!open || !this.awaitsAnswer(jobId)) {
        throw new NoOpenQuestionError();
      }

      if (job.state !== "waiting") {
        this.addRework(
          jobId,
          `Your attempt stopped because you asked a question.\n\nYou asked: ${open.question}\n\nThe answer: ${answer}`,
          options.by === "lead",
        );
        // Answering is not another try at something that failed, so the attempt limit does not stand in its way.
        this.transitionManually(jobId, job.version, "queued", { ...options, retryAnyway: true });
      }

      this.db
        .prepare("UPDATE job_questions SET answer = ?, answered_at = ?, by_lead = ? WHERE id = ?")
        .run(answer, Date.now(), options.by ? 1 : 0, open.id);

      return this.question(jobId)!;
    });
  }

  /**
   * Token and cost totals for the last `days` days, in total and per day (UTC), optionally for one repository.
   * Cost counts only runs whose CLI reported one, so `costKnownRuns` says how many that was.
   */
  usageSummary(days: number, repositoryId?: string, now = Date.now()): UsageSummary {
    const since = now - days * 24 * 60 * 60 * 1000;
    const rows = this.db
      .prepare(`
      SELECT strftime('%Y-%m-%d', u.created_at / 1000, 'unixepoch') AS day, j.lead,
        COUNT(*) AS runs,
        SUM(u.input_tokens) AS input_tokens,
        SUM(u.output_tokens) AS output_tokens,
        SUM(u.cache_read_tokens) AS cache_read_tokens,
        SUM(u.cache_write_tokens) AS cache_write_tokens,
        SUM(u.cost_usd) AS cost_usd,
        SUM(CASE WHEN u.cost_usd IS NULL THEN 0 ELSE 1 END) AS cost_known_runs
      FROM job_usage u JOIN jobs j ON j.id = u.job_id
      WHERE u.created_at >= ? AND (? IS NULL OR j.repository_id = ?)
      GROUP BY day, j.lead ORDER BY day, j.lead
    `)
      .all(since, repositoryId ?? null, repositoryId ?? null)
      .map((value) =>
        z
          .object({
            day: z.string(),
            lead: z.number().int(),
            runs: z.number().int(),
            input_tokens: z.number(),
            output_tokens: z.number(),
            cache_read_tokens: z.number(),
            cache_write_tokens: z.number(),
            cost_usd: z.number().nullable(),
            cost_known_runs: z.number().int(),
          })
          .parse(value),
      );
    const total = noUsage();
    const lead = noUsage();
    const byDay: UsageSummary["byDay"] = [];

    for (const row of rows) {
      if (byDay.at(-1)?.day !== row.day) {
        byDay.push({ day: row.day, ...noUsage() });
      }

      for (const sum of [total, byDay.at(-1)!, ...(row.lead ? [lead] : [])]) {
        sum.runs += row.runs;
        sum.inputTokens += row.input_tokens;
        sum.outputTokens += row.output_tokens;
        sum.cacheReadTokens += row.cache_read_tokens;
        sum.cacheWriteTokens += row.cache_write_tokens;
        sum.costUsd += row.cost_usd ?? 0;
        sum.costKnownRuns += row.cost_known_runs;
      }
    }

    return { days, total, lead, byDay };
  }

  /** Proof files for a job, newest first. Files older than the retention period are removed first. */
  proofs(jobId: string): ProofSummary[] {
    this.db.prepare("DELETE FROM job_proofs WHERE created_at < ?").run(Date.now() - proofRetentionMs);

    return this.db
      .prepare(`
      SELECT id, generation, name, kind, type, size, created_at FROM job_proofs
      WHERE job_id = ? ORDER BY created_at DESC, rowid DESC
    `)
      .all(jobId)
      .map((value) => {
        const row = z
          .object({
            id: z.string(),
            generation: z.number().int(),
            name: z.string(),
            kind: z.enum(["image", "text"]),
            type: z.string(),
            size: z.number().int(),
            created_at: z.number().int(),
          })
          .parse(value);

        return {
          id: row.id,
          generation: row.generation,
          name: row.name,
          kind: row.kind,
          type: row.type,
          size: row.size,
          createdAt: row.created_at,
        };
      });
  }

  /** One proof file's bytes and content type, or null. */
  proof(jobId: string, id: string): { type: string; bytes: Uint8Array } | null {
    const row = this.db
      .prepare("SELECT type, content, created_at FROM job_proofs WHERE job_id = ? AND id = ?")
      .get(jobId, id);

    if (!row) {
      return null;
    }

    const parsed = z.object({ type: z.string(), content: z.instanceof(Uint8Array), created_at: z.number() }).parse(row);

    return parsed.created_at < Date.now() - proofRetentionMs ? null : { type: parsed.type, bytes: parsed.content };
  }

  /** Progress notes, oldest first. Only the latest `limit` are returned. */
  notes(jobId: string, limit = 300): StoredNote[] {
    return this.db
      .prepare(`
      SELECT id, generation, source, text, created_at FROM (
        SELECT id, generation, source, text, created_at FROM job_notes WHERE job_id = ? ORDER BY id DESC LIMIT ?
      ) ORDER BY id
    `)
      .all(jobId, limit)
      .map((value) => {
        const row = z
          .object({
            id: z.number().int(),
            generation: z.number().int(),
            source: z.enum(["worker", "agent"]),
            text: z.string(),
            created_at: z.number().int(),
          })
          .parse(value);

        return {
          id: row.id,
          generation: row.generation,
          source: row.source,
          text: row.text,
          createdAt: row.created_at,
        };
      });
  }

  deliveries(jobId: string): StoredDelivery[] {
    return this.db
      .prepare(`
      SELECT generation, status, branch, head_sha, pull_request_url, pull_request_number, detail, created_at, merge_until
      FROM job_deliveries WHERE job_id = ? ORDER BY generation DESC LIMIT 20
    `)
      .all(jobId)
      .map((value) => {
        const row = z
          .object({
            generation: z.number().int(),
            status: z.string(),
            branch: z.string(),
            head_sha: z.string().nullable(),
            pull_request_url: z.string().nullable(),
            pull_request_number: z.number().int().nullable(),
            detail: z.string(),
            created_at: z.number().int(),
            merge_until: z.number().int().nullable(),
          })
          .parse(value);

        return {
          ...deliveryReport.parse({
            status: row.status,
            branch: row.branch,
            headSha: row.head_sha,
            pullRequestUrl: row.pull_request_url,
            pullRequestNumber: row.pull_request_number,
            detail: row.detail,
            ...(row.merge_until === null ? {} : { mergeWhenGreen: true }),
          }),
          generation: row.generation,
          createdAt: row.created_at,
        };
      });
  }

  /** What agents are on right now, longest running first, and how many jobs wait for a free place. */
  activity(): { running: { number: number | null; title: string; since: number }[]; queued: number } {
    const running = this.db
      .prepare(`
      SELECT CASE WHEN j.lead = 0 THEN j.number END AS number, j.title, a.created_at AS since
      FROM jobs j JOIN job_attempts a ON a.job_id = j.id
        AND a.generation = (SELECT MAX(generation) FROM job_attempts WHERE job_id = j.id)
      WHERE j.archived = 0 AND j.state IN ('claimed', 'working', 'verifying')
      ORDER BY a.created_at, j.rowid
    `)
      .all()
      .map((row) => z.object({ number: z.number().nullable(), title: z.string(), since: z.number() }).parse(row));
    const { queued } = z
      .object({ queued: z.number() })
      .parse(
        this.db
          .prepare(
            "SELECT COUNT(*) AS queued FROM jobs WHERE state = 'queued' AND archived = 0 AND held = 0 AND lead = 0",
          )
          .get(),
      );

    return { running, queued };
  }

  list(input: ListJobsInput = {}): JobPage {
    const { limit, cursor, repositoryId, archived } = listJobsInput.parse(input);
    const scope = repositoryId === undefined ? "" : "repository_id = ? AND ";
    const scoped = [...(repositoryId === undefined ? [] : [repositoryId]), archived ? 1 : 0];
    const rows = cursor
      ? this.db
          .prepare(`
          SELECT * FROM jobs
          WHERE ${scope}lead = 0 AND archived = ? AND (created_at < ? OR (created_at = ? AND id < ?))
          ORDER BY created_at DESC, id DESC LIMIT ?
        `)
          .all(...scoped, cursor.createdAt, cursor.createdAt, cursor.id, limit + 1)
      : this.db
          .prepare(`
          SELECT * FROM jobs
          WHERE ${scope}lead = 0 AND archived = ?
          ORDER BY created_at DESC, id DESC LIMIT ?
        `)
          .all(...scoped, limit + 1);
    const jobs = rows.slice(0, limit).map(toJob);
    const last = jobs.at(-1);

    return {
      jobs,
      nextCursor: rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null,
    };
  }

  transition(id: string, expectedVersion: number, next: JobState): Job {
    const state = jobState.parse(next);
    z.number().int().min(1).parse(expectedVersion);

    return this.transaction(() => {
      const current = this.get(id);

      if (!current) {
        throw new Error("Job not found");
      }

      const activeAttempt = this.db
        .prepare(`
        SELECT id FROM job_attempts
        WHERE job_id = ? AND state IN ('claimed', 'working', 'waiting', 'verifying')
        LIMIT 1
      `)
        .get(id);

      if (activeAttempt) {
        throw new Error("Active job attempts require a fenced transition");
      }

      if (current.version !== expectedVersion) {
        throw new Error("Job version conflict");
      }

      if (!canTransition(current.state, state)) {
        throw new InvalidJobTransitionError(current.state, state);
      }

      return this.updateStateInside(current, state);
    });
  }

  /** What the agent was unsure about and what people sent back, oldest first. */
  reviewNotes(jobId: string, limit = 50): ReviewNote[] {
    return this.db
      .prepare(`
      SELECT id, generation, kind, text, created_at, by_lead FROM (
        SELECT id, generation, kind, text, created_at, by_lead FROM job_review_notes WHERE job_id = ? ORDER BY id DESC LIMIT ?
      ) ORDER BY id
    `)
      .all(jobId, limit)
      .map((value) => {
        const row = z
          .object({
            id: z.number().int(),
            generation: z.number().int(),
            kind: z.enum(["unsure", "rework"]),
            text: z.string(),
            created_at: z.number().int(),
            by_lead: z.number().int(),
          })
          .parse(value);

        return {
          id: row.id,
          generation: row.generation,
          kind: row.kind,
          text: row.text,
          createdAt: row.created_at,
          ...(row.by_lead ? { byLead: true as const } : {}),
        };
      });
  }

  /** How many questions the agent asked in one attempt. */
  questionCount(jobId: string, generation: number): number {
    return z
      .object({ n: z.number().int() })
      .parse(
        this.db
          .prepare("SELECT COUNT(*) AS n FROM job_questions WHERE job_id = ? AND generation = ?")
          .get(jobId, generation),
      ).n;
  }

  /**
   * A person sends a job in Review back to the queue with feedback for the next attempt. It is the person's own
   * choice to pay for another run, so the attempt limit does not apply.
   */
  sendBack(
    id: string,
    expectedVersion: number,
    feedback: string,
    options: { startOver?: boolean; by?: "lead" } = {},
  ): Job {
    const text = z.string().trim().min(1).max(4_000).parse(feedback);
    z.number().int().min(1).parse(expectedVersion);

    return this.transaction(() => {
      const current = this.get(id);

      if (!current) {
        throw new JobNotFoundError();
      }

      if (current.version !== expectedVersion) {
        throw new JobVersionConflictError();
      }

      if (current.state !== "ready") {
        throw new InvalidJobTransitionError(current.state, "queued");
      }

      this.addRework(id, text, options.by === "lead");
      this.setNextAttempt(id, this.nextAttempt(id, options.startOver) === "start_over" ? "start_over" : null);

      return this.updateStateInside(current, "queued", options.by ? { by: options.by } : {});
    });
  }

  /**
   * A person asks for a failed delivery to be tried again. The next attempt sends the commits already saved: no
   * agent runs, so nothing is spent and the attempt limit does not apply.
   */
  redeliver(id: string, expectedVersion: number, options: { step?: true } = {}): Job {
    z.number().int().min(1).parse(expectedVersion);

    return this.transaction(() => {
      const current = this.get(id);

      if (!current) {
        throw new JobNotFoundError();
      }

      if (current.version !== expectedVersion) {
        throw new JobVersionConflictError();
      }

      const work = undeliveredWork(this.db, id);

      if (current.state !== "ready" || !work || work.holdsSecret) {
        throw new InvalidJobTransitionError(current.state, "queued");
      }

      this.setNextAttempt(id, "redeliver");

      return this.updateStateInside(current, "queued", options.step ? { step: "redeliver" } : {});
    });
  }

  /** How an attempt the person asks for should go, when they did not press "Try delivery again". */
  private nextAttempt(jobId: string, startOver: boolean | undefined): "redeliver" | "start_over" | null {
    // A request to start over that no attempt has acted on yet still stands.
    const pending = this.db.prepare("SELECT mode FROM job_next_attempt WHERE job_id = ?").get(jobId)?.mode;
    const work = undeliveredWork(this.db, jobId);

    // Commits that hold a secret are never built on: the value would go with them.
    if (startOver || pending === "start_over" || work?.holdsSecret) {
      return "start_over";
    }

    // Finished work that never arrived only needs sending.
    return work ? "redeliver" : null;
  }

  /** How the person asked for the next attempt to go. Each new request replaces the one before. */
  private setNextAttempt(jobId: string, mode: "redeliver" | "start_over" | null): void {
    this.db.prepare("DELETE FROM job_next_attempt WHERE job_id = ?").run(jobId);

    if (mode) {
      this.db.prepare("INSERT INTO job_next_attempt (job_id, mode) VALUES (?, ?)").run(jobId, mode);
    }
  }

  /**
   * Owner-driven transition. Moving a failed, stopped or interrupted job back to the queue is a retry; once the
   * job has used the configured number of attempts it needs `retryAnyway`, so a loop of paid runs is a choice.
   */
  transitionManually(
    id: string,
    expectedVersion: number,
    next: JobState,
    options: { retryAnyway?: boolean; startOver?: boolean; by?: "lead" } = {},
  ): Job {
    const state = jobState.parse(next);
    z.number().int().min(1).parse(expectedVersion);

    return this.transaction(() => {
      const current = this.get(id);

      if (!current) {
        throw new JobNotFoundError();
      }

      if (current.version !== expectedVersion) {
        throw new JobVersionConflictError();
      }

      const activeAttempt = this.db
        .prepare(`
        SELECT id FROM job_attempts
        WHERE job_id = ? AND state IN ('claimed', 'working', 'waiting', 'verifying')
        LIMIT 1
      `)
        .get(id);

      if (activeAttempt) {
        // Stopping is the one change the owner can make under a worker. Ending the attempt frees its place at once,
        // and the worker's next heartbeat is refused, which stops the agent.
        if (state !== "stopped") {
          throw new ActiveJobAttemptConflictError();
        }

        this.db
          .prepare("UPDATE job_attempts SET state = 'interrupted', updated_at = ? WHERE job_id = ? AND id = ?")
          .run(Date.now(), id, z.object({ id: z.string() }).parse(activeAttempt).id);
      } else if (!ownerTransitions[current.state]?.includes(state)) {
        throw new InvalidJobTransitionError(current.state, state);
      }

      if (state === "queued" && !options.retryAnyway) {
        const { count } = z
          .object({ count: z.number().int() })
          .parse(this.db.prepare("SELECT COUNT(*) AS count FROM job_attempts WHERE job_id = ?").get(id));
        const { maxAttempts } = readSettings(this.db);

        if (count >= maxAttempts) {
          throw new RetryLimitError(count, maxAttempts);
        }
      }

      if (state === "queued") {
        this.setNextAttempt(id, this.nextAttempt(id, options.startOver));
      }

      return this.updateStateInside(current, state, options.by ? { by: options.by } : {});
    });
  }

  /**
   * The lead agent queues a failed job again and says what to do differently. The attempt limit applies unless the
   * owner asked for another try.
   */
  retryWithGuidance(id: string, expectedVersion: number, guidance: string, retryAnyway = false): Job {
    const text = z.string().trim().min(1).max(4_000).parse(guidance);

    return this.transaction(() => {
      this.addRework(id, text, true);

      return this.transitionManually(id, expectedVersion, "queued", { by: "lead", retryAnyway });
    });
  }

  /** How many more attempts the job may have before someone has to allow more. */
  attemptsLeft(id: string): number {
    const { count } = z
      .object({ count: z.number().int() })
      .parse(this.db.prepare("SELECT COUNT(*) AS count FROM job_attempts WHERE job_id = ?").get(id));

    return Math.max(0, readSettings(this.db).maxAttempts - count);
  }

  /** Whether the latest attempt ran out of time although it had twice as long. */
  needsMoreThanTime(id: string): boolean {
    const latest = this.db
      .prepare("SELECT timed_out, more_time FROM job_attempts WHERE job_id = ? ORDER BY generation DESC LIMIT 1")
      .get(id);

    return latest?.timed_out === 1 && latest.more_time === 1;
  }

  /** Finishes a job in Review whose pull request a person merged themselves: merging was the review. */
  finishMerged(id: string, expectedVersion: number): void {
    this.transaction(() => {
      const job = this.get(id);

      if (job?.state === "ready" && job.version === expectedVersion) {
        this.updateStateInside(job, "done", { automatic: true, step: "finish" });
      }
    });
  }

  /** Queues a job that did not end well again, by the factory itself. */
  requeue(id: string, expectedVersion: number, step: string): void {
    this.transaction(() => {
      const job = this.get(id);

      if (job?.version === expectedVersion && (job.state === "failed" || job.state === "interrupted")) {
        this.updateStateInside(job, "queued", { step });
      }
    });
  }

  /**
   * Ends the attempt of an agent whose question waits for the owner, so its place is free. Answering later queues the
   * job again.
   */
  parkQuestion(id: string, expectedVersion: number, now = Date.now()): void {
    this.transaction(() => {
      const job = this.get(id);

      if (job?.state !== "waiting" || job.version !== expectedVersion || !this.awaitsAnswer(id)) {
        return;
      }

      // The worker's next heartbeat is refused, which stops the agent.
      this.db
        .prepare("UPDATE job_attempts SET state = 'interrupted', updated_at = ? WHERE job_id = ? AND state = 'waiting'")
        .run(now, id);
      const { version } = this.updateStateInside(job, "interrupted", { step: "park_question" });
      // The owner's item is about the same question still.
      this.db.prepare("UPDATE lead_items SET version = ? WHERE subject_job_id = ? AND state = 'open'").run(version, id);
    });
  }

  /** The branch has a newer commit than the one delivered. Its checks start again, so the wait for them does too. */
  moveHead(jobId: string, generation: number, headSha: string, now = Date.now()): void {
    this.db
      .prepare("UPDATE job_deliveries SET head_sha = ?, created_at = ? WHERE job_id = ? AND generation = ?")
      .run(headSha, now, jobId, generation);
  }

  /** Open pull requests of jobs that a split replaced. */
  replacedPullRequests(): { jobId: string; generation: number; owner: string; name: string; number: number }[] {
    return this.db
      .prepare(`
      SELECT j.id AS jobId, d.generation, r.owner, r.name, d.pull_request_number AS number
      FROM jobs j
      JOIN repositories r ON r.id = j.repository_id AND r.provider = 'github'
      JOIN job_deliveries d ON d.job_id = j.id AND d.pull_request_number IS NOT NULL
        AND d.generation = (
          SELECT MAX(generation) FROM job_deliveries WHERE job_id = j.id AND pull_request_number IS NOT NULL
        )
      WHERE d.status IN ('pull_request_open', 'not_merged') AND d.closed = 0
        AND EXISTS (SELECT 1 FROM jobs part WHERE part.split_from = j.id)
      LIMIT 20
    `)
      .all()
      .map((row) =>
        z
          .object({
            jobId: z.string(),
            generation: z.number().int(),
            owner: z.string(),
            name: z.string(),
            number: z.number().int(),
          })
          .parse(row),
      );
  }

  /** What the next attempt is told about the ones before it. */
  private addRework(id: string, text: string, byLead: boolean): void {
    this.db
      .prepare(`
      INSERT INTO job_review_notes (job_id, generation, kind, text, created_at, by_lead)
      VALUES (?, ?, 'rework', ?, ?, ?)
    `)
      .run(id, this.latestAttempt(id)?.generation ?? 0, text, Date.now(), byLead ? 1 : 0);
  }

  private updateStateInside(current: Job, state: JobState, source: ChangeSource = {}): Job {
    if (state === "queued") {
      assertNotRemoved(this.db, current.repositoryId);
    }

    const version = current.version + 1;
    const update = this.db
      .prepare(`
      UPDATE jobs SET state = ?, version = ?, archived = 0
      WHERE id = ? AND version = ? AND state = ?
    `)
      .run(state, version, current.id, current.version, current.state);

    if (Number(update.changes) !== 1) {
      const latest = this.get(current.id);

      if (!latest) {
        throw new JobNotFoundError();
      }

      if (latest.version !== current.version) {
        throw new JobVersionConflictError();
      }

      throw new InvalidJobTransitionError(latest.state, state);
    }

    this.db
      .prepare(`
      INSERT INTO job_events (job_id, sequence, type, data, created_at)
      VALUES (?, ?, 'state_changed', ?, ?)
    `)
      .run(
        current.id,
        version,
        JSON.stringify({ from: current.state, to: state, ...source }),
        new Date().toISOString(),
      );

    return { ...current, state, version };
  }

  events(id: string, after = 0): JobEvent[] {
    const sequence = z.number().int().min(0).parse(after);

    return this.db
      .prepare(`
      SELECT sequence, type, data, created_at FROM job_events
      WHERE job_id = ? AND sequence > ? ORDER BY sequence LIMIT 100
    `)
      .all(id, sequence)
      .map((value) => {
        const row = z
          .object({
            sequence: z.number(),
            type: z.enum(["created", "state_changed"]),
            data: z.string(),
            created_at: z.string(),
          })
          .parse(value);

        return {
          sequence: row.sequence,
          type: row.type,
          data: z.object({ from: jobState, to: jobState }).nullable().parse(JSON.parse(row.data)),
          createdAt: row.created_at,
        };
      });
  }

  private transaction<T>(operation: () => T): T {
    return inTransaction(this.db, operation);
  }

  close(): void {
    this.db.close();
  }
}
