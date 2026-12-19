import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { AgentProvider } from "../agents/runner.ts";
import { maxConcurrentJobs } from "../agents/slots.ts";
import { type DeliveryMode, deliveryMode, effectiveDeliveryMode, mergeWaitMs } from "../delivery/policy.ts";
import { type DeliveryReport, deliveryReport } from "../delivery/report.ts";
import { authorityCertificate } from "../gateway/authority.ts";
import { jobPass } from "../gateway/pass.ts";
import { maxReply, NEW_PROJECT_ID } from "../goals/new-project.ts";
import { type GoalIssue, goalIssue, goalPlan } from "../goals/plan.ts";
import { canTransition, InvalidJobTransitionError, type Job, type JobState } from "../jobs/model.ts";
import { agentDecisions } from "../knowledge/decisions.ts";
import {
  type LeadKind,
  type LeadMaterial,
  leadKinds,
  maxLeadImageData,
  type StoredLeadMaterial,
  storedLeadMaterial,
  withoutImages,
} from "../lead/decision.ts";
import { maskNote, maxNotesPerJob, progressNotes } from "../progress/notes.ts";
import {
  checkProof,
  maxImageBytes,
  maxProofsPerAttempt,
  maxProofsPerJob,
  type ProofKind,
  proofRetentionMs,
} from "../proofs/model.ts";
import { repositoryChecks } from "../repositories/model.ts";
import { environmentName, maxSecretRequest } from "../secrets/env.ts";
import { canBeKept, usesModelHost } from "../secrets/protect.ts";
import { standInFor } from "../secrets/stand-in.ts";
import { type AgentLimits, agentLimits } from "../usage/limits.ts";
import { type RunUsage, usageInput } from "../usage/model.ts";
import { authenticateWorker, WorkerAuthenticationError } from "../workers/credentials.ts";
import { openDatabase } from "./database.ts";
import { recordAgentDecisions, repositoryKnowledge } from "./decisions.ts";
import { dependencyUnmet } from "./dependencies.ts";
import { DesignStore } from "./designs.ts";
import { openEnvironment } from "./environment.ts";
import { toJob } from "./jobs.ts";
import { LeadStore } from "./lead.ts";
import { pausedProviders, recordLimits } from "./limits.ts";
import { readSettings } from "./settings.ts";
import { literals, placeholders } from "./sql.ts";
import { undeliveredWork } from "./undelivered.ts";

const provider = z.enum(["claude", "codex", "copilot"]);
export const requestedProvidersSchema = z
  .array(provider)
  .min(1)
  .max(3)
  .refine((values) => new Set(values).size === values.length);
const claimInput = z
  .object({
    workerId: z.string().trim().min(1).max(200),
    requestId: z.string().uuid(),
    providers: requestedProvidersSchema,
    // Asks for the lead agent's runs only. Without it, none of them is handed out.
    lane: z.literal("lead").optional(),
  })
  .strict();
const leaseInput = z
  .object({
    attemptId: z.string().uuid(),
    generation: z.number().int().min(1),
    workerId: z.string().trim().min(1).max(200),
  })
  .strict();
const workerLeaseInput = leaseInput.omit({ workerId: true });
const attemptRow = z.object({
  id: z.string(),
  job_id: z.string(),
  generation: z.number().int().min(1),
  worker_id: z.string(),
  state: z.enum(["claimed", "working", "waiting", "verifying"]),
  lease_expires_at: z.number().int(),
});
const claimReplayRow = attemptRow.extend({
  state: z.enum(["claimed", "working", "waiting", "verifying", "ready", "failed", "interrupted"]),
  delivery_mode: deliveryMode,
});
const repositoryRow = z.object({
  provider: z.enum(["github", "bitbucket"]),
  owner: z.string(),
  name: z.string(),
  default_branch: z.string(),
  delivery_mode: deliveryMode.nullable(),
  checks: z.string(),
  playbook: z.string(),
});
/** A design file sent by an attempt that is not designing a product. */
export class NotDesigningError extends Error {
  constructor() {
    super("This attempt is not designing a product");
    this.name = "NotDesigningError";
  }
}

export class ProofLimitError extends Error {
  constructor() {
    super("Too many proof files for this attempt");
  }
}

const activeStates = literals(["claimed", "working", "waiting", "verifying"]);
// A job put back by itself is still having its work saved; another slot must not start without it.
const savingMs = 60_000;
const expirySweepLimit = 100;

export type LeaseRepository = {
  provider: "github" | "bitbucket";
  owner: string;
  name: string;
  defaultBranch: string;
  // Commands the worker runs after the agent; all must pass before the job reaches Review.
  checks: string[];
  // Instructions from the Playbooks page, added to the agent's playbook.
  playbook: string;
  // Decisions and notes from the Reference page, newest first, at most 24 KB.
  knowledge: string;
};

function checksOf(value: string): string[] {
  try {
    return repositoryChecks.parse(JSON.parse(value));
  } catch {
    return [];
  }
}

export type Lease = {
  conflict?: { branch: string; pullRequestUrl: string; pullRequestNumber: number };
  // The open pull request of an earlier attempt, which this one carries on from.
  continues?: { branch: string; pullRequestUrl: string; pullRequestNumber: number };
  // Send the saved commits again, without running an agent: those of the delivery that failed.
  redeliver?: { generation: number; headSha: string | null };
  // The person asked for the work to be done again, leaving what was saved.
  startOver?: boolean;
  // An earlier attempt finished work, so it must still be there.
  expectsWork?: boolean;
  // The connections this attempt may use, and what it shows the gateway to use them.
  mcp?: { pass: string; servers: string[] };
  // Set when some of the environment holds stand-ins: what the proxy asks for, and the certificate to trust.
  proxy?: { pass: string; certificate: string };
  // Secrets the factory keeps that this job could not be given.
  withheld?: string[];
  attemptId: string;
  generation: number;
  workerId: string;
  expiresAt: number;
  job: Job;
  // The repository's secrets and the job's own variables, opened for the claiming worker only.
  environment: Record<string, string>;
  // Which of those are repository secrets: their values must not end up in a commit.
  secretNames: string[];
  // The policy that applies to this attempt, fixed when it is claimed.
  deliveryMode: DeliveryMode;
  repository: LeaseRepository | null;
  // What a person said when they sent the previous attempt back from Review, if they did.
  feedback: string | null;
  // Set when the job plans a goal: the worker runs it read-only and returns a plan instead of a change.
  plan: {
    goalId: string;
    title: string;
    description: string;
    conversation: string;
    // The latest plan as JSON, or "" before the first one.
    currentPlan: string;
    issues: GoalIssue[];
    newProject: boolean;
    discussing: boolean;
    // One phase of a larger goal: plan its jobs, never split it again.
    phase: boolean;
    // A product to work out: plan a brief and the goals that build it.
    product: boolean;
    // Prepares the app for the App Store: the plan must hold the fixed launch jobs.
    storeLaunch: boolean;
    // Set when the planner designs the product too, and writes a pack of mockups next to the plan.
    design?: "new" | "existing";
    // The newest version of the design and the one the person's latest message names, without screenshots.
    designVersions?: { version: number; files: { path: string; text: string }[] }[];
  } | null;
  // GitHub issues this job covers, and whether its pull request closes each one.
  issues: { number: number; closes: boolean }[];
  // An earlier attempt ran out of time, so this one gets twice as long.
  moreTime?: boolean;
  // Set when this is a run of the lead agent: it judges what it is given and returns a decision.
  lead: { kind: LeadKind; material: LeadMaterial; headSha: string | null } | null;
};

type ClaimOutcome = { kind: "lost" } | { kind: "empty" } | { kind: "claimed"; lease: Lease };

export class LeaseLostError extends Error {
  constructor() {
    super("Worker lease is expired, invalid or no longer active");
    this.name = "LeaseLostError";
  }
}

export class WorkerCapabilityMismatchError extends Error {
  constructor() {
    super("Requested providers exceed registered worker capabilities");
    this.name = "WorkerCapabilityMismatchError";
  }
}

export class ClaimRequestConflictError extends Error {
  constructor() {
    super("Claim request was previously used for a different provider");
    this.name = "ClaimRequestConflictError";
  }
}

const notesInput = z
  .object({
    worker: progressNotes.optional(),
    agent: progressNotes.optional(),
  })
  .strict();

export type ProgressNotesInput = z.input<typeof notesInput>;

const maxUsageRowsPerAttempt = 50;

export class ClaimStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly maxConcurrent: number | undefined;
  private readonly secretKey: Buffer | undefined;
  private readonly authorityDirectory: string | undefined;

  constructor(
    path: string,
    options: {
      now?: () => number;
      leaseMs?: number;
      maxConcurrent?: number;
      secretKey?: Buffer;
      // Where the proxy's certificate is. Without it, secrets the factory keeps are given to no job.
      authorityDirectory?: string;
    } = {},
  ) {
    this.secretKey = options.secretKey;
    this.authorityDirectory = options.authorityDirectory;
    this.leaseMs = z
      .number()
      .int()
      .min(5_000)
      .max(300_000)
      .parse(options.leaseMs ?? 60_000);
    this.maxConcurrent =
      options.maxConcurrent === undefined
        ? undefined
        : z.number().int().min(1).max(maxConcurrentJobs).parse(options.maxConcurrent);
    this.now = options.now ?? Date.now;
    this.db = openDatabase(path);
  }

  /** The caller must authenticate the worker and supply its registered capabilities. */
  claimNext(input: z.input<typeof claimInput>): Lease | null {
    const request = claimInput.parse(input);
    const result = this.transaction(() => this.claimInside(request, this.clock()));

    return this.claimResult(result);
  }

  claimForCredential(
    credential: string,
    requestId: string,
    providers?: z.input<typeof requestedProvidersSchema>,
    lane?: "lead",
  ): Lease | null {
    const parsedRequestId = z.string().uuid().parse(requestId);
    const requestedProviders = providers === undefined ? undefined : requestedProvidersSchema.parse(providers);
    const result = this.transaction(() => {
      const worker = this.authenticatedWorker(credential);

      if (requestedProviders?.some((value) => !worker.providers.includes(value))) {
        throw new WorkerCapabilityMismatchError();
      }

      return this.claimInside(
        {
          workerId: worker.id,
          requestId: parsedRequestId,
          providers: requestedProviders ?? worker.providers,
          lane,
        },
        this.clock(),
      );
    });

    return this.claimResult(result);
  }

  private claimInside(request: z.output<typeof claimInput>, now: number): ClaimOutcome {
    this.interruptExpired(now);
    const settings = readSettings(this.db);

    const previous = this.db
      .prepare(`
      SELECT id, job_id, generation, worker_id, state, lease_expires_at, delivery_mode
      FROM job_attempts WHERE worker_id = ? AND request_id = ?
    `)
      .get(request.workerId, request.requestId);

    if (previous) {
      const attempt = claimReplayRow.parse(previous);

      if (!["claimed", "working", "waiting", "verifying"].includes(attempt.state)) {
        return { kind: "lost" };
      }

      const job = this.job(attempt.job_id);

      if (!request.providers.includes(job.provider)) {
        throw new ClaimRequestConflictError();
      }

      return {
        kind: "claimed",
        lease: {
          attemptId: attempt.id,
          generation: attempt.generation,
          workerId: attempt.worker_id,
          expiresAt: attempt.lease_expires_at,
          job: this.withDefaults(job),
          ...this.contentsFor(job, attempt.id, attempt.generation, attempt.delivery_mode),
        },
      };
    }

    const lead = request.lane === "lead" ? 1 : 0;
    const { count } = z.object({ count: z.number().int() }).parse(
      this.db
        .prepare(`
        SELECT COUNT(*) AS count FROM job_attempts a JOIN jobs j ON j.id = a.job_id
        WHERE a.state IN (${activeStates}) AND j.lead = ?
      `)
        .get(lead),
    );

    // The lead agent has one place, on top of those for building.
    const maxConcurrent = lead ? 1 : Math.min(settings.maxConcurrent, this.maxConcurrent ?? settings.maxConcurrent);
    // An agent that has hit its usage limit gets no work until it resets.
    const paused = pausedProviders(this.db, now);
    const enabledProviders = request.providers.filter(
      (value) => settings.enabledProviders.includes(value) && !paused.has(value),
    );

    if (count >= maxConcurrent || enabledProviders.length === 0) {
      return { kind: "empty" };
    }

    const marks = placeholders(enabledProviders);
    const row = this.db
      .prepare(`
      SELECT * FROM jobs
      WHERE state = 'queued' AND held = 0 AND lead = ? AND (worker_id IS NULL OR worker_id = ?)
        AND provider IN (${marks})
        AND NOT EXISTS (
          SELECT 1 FROM job_dependencies d JOIN jobs dep ON dep.id = d.depends_on_job_id
          WHERE d.job_id = jobs.id AND ${dependencyUnmet}
        )
        AND NOT EXISTS (
          SELECT 1 FROM job_events e WHERE e.job_id = jobs.id AND e.sequence = jobs.version AND e.created_at > ?
            AND json_extract(e.data, '$.to') = 'queued' AND json_extract(e.data, '$.automatic')
        )
        ${
          this.secretKey
            ? ""
            : "AND NOT EXISTS (SELECT 1 FROM job_environment WHERE job_environment.job_id = jobs.id) " +
              "AND NOT EXISTS (SELECT 1 FROM repository_secrets s WHERE s.repository_id = jobs.repository_id)"
        }
      ORDER BY created_at, rowid
      LIMIT 1
    `)
      .get(lead, request.workerId, ...enabledProviders, new Date(now - savingMs).toISOString());

    if (!row) {
      return { kind: "empty" };
    }

    const job = toJob(row);
    const { generation } = z.object({ generation: z.number().int().min(1) }).parse(
      this.db
        .prepare(`
        SELECT COALESCE(MAX(generation), 0) + 1 AS generation FROM job_attempts WHERE job_id = ?
      `)
        .get(job.id),
    );
    const attemptId = randomUUID();
    const expiresAt = now + this.leaseMs;
    const registered = this.repositoryFor(job.repositoryId);
    const mode =
      registered && !lead
        ? effectiveDeliveryMode(settings.deliveryMode, registered.deliveryMode, registered.repository.provider)
        : "manual";

    this.db
      .prepare(`
      INSERT INTO job_attempts (
        id, job_id, generation, worker_id, request_id, state, lease_expires_at, created_at, updated_at,
        delivery_mode
      )
      VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?)
    `)
      .run(attemptId, job.id, generation, request.workerId, request.requestId, expiresAt, now, now, mode);
    this.db
      .prepare(`
      UPDATE job_attempts SET redelivery = 1
      WHERE id = ? AND EXISTS (SELECT 1 FROM job_next_attempt n WHERE n.job_id = ? AND n.mode = 'redeliver')
    `)
      .run(attemptId, job.id);

    const contents = this.contentsFor(job, attemptId, generation, mode);

    if (contents.moreTime) {
      this.db.prepare("UPDATE job_attempts SET more_time = 1 WHERE id = ?").run(attemptId);
    }

    return {
      kind: "claimed",
      lease: {
        attemptId,
        generation,
        workerId: request.workerId,
        expiresAt,
        job: this.withDefaults(this.moveJob(job, "claimed")),
        ...contents,
      },
    };
  }

  /** What an attempt is given to work with. */
  private contentsFor(
    job: Job,
    attemptId: string,
    generation: number,
    mode: DeliveryMode,
  ): Omit<Lease, "attemptId" | "generation" | "workerId" | "expiresAt" | "job"> {
    const repository = this.repositoryFor(job.repositoryId)?.repository ?? null;
    const run = this.leadRunOf(job.id);

    // It reads what others wrote, so it holds nothing worth taking: no secrets, connections or way to deliver.
    if (run) {
      const { kind, material, headSha } = run;

      return {
        environment: {},
        secretNames: [],
        deliveryMode: "manual",
        repository,
        feedback: null,
        plan: null,
        issues: [],
        lead: { kind, material, headSha },
      };
    }

    return {
      ...this.handover(job.id, attemptId, job.provider),
      deliveryMode: mode,
      repository,
      feedback: this.feedbackFor(job.id, generation),
      plan: this.planFor(job.id),
      issues: this.issuesFor(job.id),
      ...(this.ranOutOfTime(job.id) ? { moreTime: true } : {}),
      lead: null,
      ...this.extrasFor(job, attemptId, mode),
    };
  }

  private ranOutOfTime(jobId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM job_attempts WHERE job_id = ? AND timed_out = 1").get(jobId));
  }

  private leadRunOf(jobId: string): (NonNullable<Lease["lead"]> & { id: string }) | null {
    const row = this.db
      .prepare("SELECT id, kind, material, head_sha, subject_job_id FROM lead_runs WHERE job_id = ?")
      .get(jobId);

    if (!row) {
      return null;
    }

    const run = z
      .object({
        id: z.string(),
        kind: z.enum(leadKinds),
        material: z.string(),
        head_sha: z.string().nullable(),
        subject_job_id: z.string().nullable(),
      })
      .parse(row);

    return {
      id: run.id,
      kind: run.kind,
      material: withImages(storedLeadMaterial.parse(JSON.parse(run.material)), (proofId) =>
        run.subject_job_id ? this.leadImageBytes(run.subject_job_id, proofId) : null,
      ),
      headSha: run.head_sha,
    };
  }

  /** A screenshot of the reviewed job, while it is kept and small enough to give the lead. */
  private leadImageBytes(jobId: string, proofId: string): Uint8Array | null {
    const row = this.db
      .prepare("SELECT content, created_at FROM job_proofs WHERE job_id = ? AND id = ? AND kind = 'image'")
      .get(jobId, proofId);
    const proof = row && z.object({ content: z.instanceof(Uint8Array), created_at: z.number() }).parse(row);

    return proof && proof.created_at >= Date.now() - proofRetentionMs && proof.content.byteLength <= maxImageBytes
      ? proof.content
      : null;
  }

  private extrasFor(
    job: Job,
    attemptId: string,
    mode: DeliveryMode,
  ): Pick<Lease, "conflict" | "continues" | "mcp" | "redeliver" | "startOver" | "expectsWork"> {
    const earlier = this.earlierWorkFor(job.id, mode);

    return {
      ...earlier,
      ...(earlier.conflict ? {} : { ...this.savedWorkFor(job.id), ...this.connectionsFor(job, attemptId) }),
    };
  }

  /** What the person asked of this attempt, and whether an earlier one left finished work behind. */
  private savedWorkFor(jobId: string): Pick<Lease, "redeliver" | "startOver" | "expectsWork"> {
    const next = this.db.prepare("SELECT mode FROM job_next_attempt WHERE job_id = ?").get(jobId)?.mode;

    if (next === "start_over") {
      return { startOver: true };
    }

    // An attempt that was ready had verified work, unless all of it was done outside the repository.
    const finished = this.db
      .prepare(`
      SELECT 1 FROM job_attempts a
      LEFT JOIN job_deliveries d ON d.job_id = a.job_id AND d.generation = a.generation
      WHERE a.job_id = ? AND a.state = 'ready' AND COALESCE(d.status, '') <> 'no_changes'
      LIMIT 1
    `)
      .get(jobId);

    const work = next === "redeliver" ? undeliveredWork(this.db, jobId) : undefined;

    return {
      ...(work ? { redeliver: { generation: work.generation, headSha: work.headSha } } : {}),
      ...(finished ? { expectsWork: true } : {}),
    };
  }

  /** The pass for the connections switched on for the job's repository. Never for planning. */
  private connectionsFor(job: Job, attemptId: string): Pick<Lease, "mcp"> {
    if (!this.secretKey || this.db.prepare("SELECT 1 FROM goals WHERE planner_job_id = ?").get(job.id)) {
      return {};
    }

    const servers = this.db
      .prepare(`
      SELECT c.name FROM repository_connections r JOIN mcp_connections c ON c.id = r.connection_id
      WHERE r.repository_id = ? ORDER BY c.name
    `)
      .all(job.repositoryId)
      .map((row) => z.object({ name: z.string() }).parse(row).name);

    return servers.length ? { mcp: { pass: jobPass(this.secretKey, attemptId), servers } } : {};
  }

  /** A conflict fix, or else the pull request to carry on from: one that is neither merged nor closed. */
  private earlierWorkFor(jobId: string, mode: DeliveryMode): Pick<Lease, "conflict" | "continues"> {
    const conflict = this.conflictFor(jobId);

    if (conflict.conflict || mode === "manual") {
      return conflict;
    }

    const row = this.db
      .prepare(`
      SELECT status, closed, branch, pull_request_url AS pullRequestUrl, pull_request_number AS pullRequestNumber
      FROM job_deliveries
      WHERE job_id = ? AND pull_request_number IS NOT NULL AND pull_request_url IS NOT NULL
      ORDER BY generation DESC LIMIT 1
    `)
      .get(jobId);

    if (!row) {
      return {};
    }

    const found = z
      .object({
        status: z.string(),
        closed: z.number().int().nullable(),
        branch: z.string(),
        pullRequestUrl: z.string(),
        pullRequestNumber: z.number().int(),
      })
      .parse(row);
    const { status, closed, ...pull } = found;

    return (status === "pull_request_open" || status === "not_merged") && !closed ? { continues: pull } : {};
  }

  /** Present when this attempt is to resolve the conflicts of the job's pull request, not to do the task again. */
  private conflictFor(jobId: string): Pick<Lease, "conflict"> {
    const row = this.db
      .prepare(`
      SELECT branch, pull_request_url AS pullRequestUrl, pull_request_number AS pullRequestNumber
      FROM conflict_fixes WHERE job_id = ?
    `)
      .get(jobId);

    return row
      ? {
          conflict: z
            .object({ branch: z.string(), pullRequestUrl: z.string(), pullRequestNumber: z.number().int() })
            .parse(row),
        }
      : {};
  }

  /**
   * Fills in the provider's default model and effort for a job that named none. A job with its own model keeps the
   * agent's own effort, because the default effort was chosen for another model.
   */
  private withDefaults(job: Job): Job {
    if (job.model) {
      return job;
    }

    const row = this.db.prepare("SELECT model, effort FROM model_defaults WHERE provider = ?").get(job.provider);

    if (!row) {
      return job;
    }

    const value = z.object({ model: z.string().nullable(), effort: z.string().nullable() }).parse(row);
    const effort = job.effort ?? value.effort;

    return { ...job, ...(value.model ? { model: value.model } : {}), ...(effort ? { effort } : {}) };
  }

  /** Whether the person wrote after this attempt started, so its answer cannot have taken that into account. */
  private hasUnreadMessage(goalId: string, attemptId: string): boolean {
    return Boolean(
      this.db
        .prepare(`
      SELECT 1 FROM goal_messages WHERE goal_id = ? AND author = 'you'
        AND created_at >= (SELECT created_at FROM job_attempts WHERE id = ?)
    `)
        .get(goalId, attemptId),
    );
  }

  private movePlannerOn(job: Job, states: readonly ("done" | "queued")[]): void {
    let from: string = "ready";

    for (const [index, to] of states.entries()) {
      const version = job.version + index + 1;
      this.db
        .prepare("UPDATE jobs SET state = ?, version = ? WHERE id = ? AND state = ?")
        .run(to, version, job.id, from);
      this.db
        .prepare(`
        INSERT INTO job_events (job_id, sequence, type, data, created_at) VALUES (?, ?, 'state_changed', ?, ?)
      `)
        .run(job.id, version, JSON.stringify({ from, to }), new Date(this.clock()).toISOString());
      from = to;
    }
  }

  private planFor(jobId: string): Lease["plan"] {
    const row = this.db
      .prepare(
        "SELECT id, title, description, new_project, discussing, parent_goal_id, product, design, store_launch FROM goals WHERE planner_job_id = ?",
      )
      .get(jobId);

    if (!row) {
      return null;
    }

    const goal = z
      .object({
        id: z.string(),
        title: z.string(),
        description: z.string(),
        new_project: z.number(),
        discussing: z.number(),
        parent_goal_id: z.string().nullable(),
        product: z.number(),
        design: z.enum(["new", "existing"]).nullable(),
        store_launch: z.number(),
      })
      .parse(row);
    const conversation = this.db
      .prepare(`
      SELECT author, text, by_lead FROM (
        SELECT id, author, text, by_lead FROM goal_messages WHERE goal_id = ? ORDER BY id DESC LIMIT 40
      )
      ORDER BY id
    `)
      .all(goal.id)
      .map((value) => {
        const message = z.object({ author: z.string(), text: z.string(), by_lead: z.number() }).parse(value);
        const author = message.author !== "you" ? "You (planner)" : message.by_lead ? "Lead agent" : "Person";
        return `${author}: ${message.text}`;
      })
      .join("\n\n")
      .slice(-24_000);
    const planned = this.db
      .prepare("SELECT plan FROM goal_plans WHERE goal_id = ? ORDER BY id DESC LIMIT 1")
      .get(goal.id);
    const issues = this.db
      .prepare("SELECT number, title, url, body FROM goal_issues WHERE goal_id = ? ORDER BY number")
      .all(goal.id)
      .map((value) => goalIssue.parse(value));

    return {
      goalId: goal.id,
      title: goal.title,
      description: goal.description,
      conversation,
      currentPlan: planned ? z.object({ plan: z.string() }).parse(planned).plan : "",
      issues,
      newProject: goal.new_project === 1,
      discussing: goal.discussing === 1,
      phase: goal.parent_goal_id !== null,
      product: goal.product === 1,
      storeLaunch: goal.store_launch === 1,
      ...(goal.design ? { design: goal.design, designVersions: this.designVersionsFor(goal.id) } : {}),
    };
  }

  /**
   * The newest version of a goal's design, and the one the person's latest message names ("go back to v2"). The
   * screenshots are left out: the planner takes new ones of whatever it writes.
   */
  private designVersionsFor(goalId: string): NonNullable<NonNullable<Lease["plan"]>["designVersions"]> {
    const designs = new DesignStore(this.db);
    const newest = designs.latest(goalId);

    if (newest === null) {
      return [];
    }

    const message = this.db
      .prepare(
        "SELECT text FROM goal_messages WHERE goal_id = ? AND author = 'you' AND by_lead = 0 ORDER BY id DESC LIMIT 1",
      )
      .get(goalId);
    const named = Number(
      (message ? z.object({ text: z.string() }).parse(message).text : "").match(/\bv(\d{1,6})\b/i)?.[1] ?? 0,
    );
    const versions = named > 0 && named < newest ? [newest, named] : [newest];

    return versions.map((version) => ({
      version,
      files: designs
        .files(goalId, version)
        .filter((file) => !file.path.startsWith("shots/"))
        .map((file) => ({ path: file.path, text: new TextDecoder().decode(file.bytes) })),
    }));
  }

  private issuesFor(jobId: string): Lease["issues"] {
    // If the job that was to close an issue is gone, whichever job covers it closes it.
    return this.db
      .prepare(`
      SELECT link.number,
        link.closes = 1 OR NOT EXISTS (
          SELECT 1 FROM job_issues other JOIN jobs ON jobs.id = other.job_id
          WHERE other.number = link.number AND other.closes = 1 AND jobs.repository_id = mine.repository_id
        ) AS closes
      FROM job_issues link JOIN jobs mine ON mine.id = link.job_id
      WHERE link.job_id = ? ORDER BY link.number
    `)
      .all(jobId)
      .map((value) => {
        const row = z.object({ number: z.number().int(), closes: z.number() }).parse(value);
        return { number: row.number, closes: row.closes === 1 };
      });
  }

  /** What was said since the last finished attempt, oldest first. */
  private feedbackFor(jobId: string, generation: number): string | null {
    const said = this.db
      .prepare(`
      SELECT text FROM job_review_notes WHERE job_id = ? AND kind = 'rework' AND generation < ? AND generation >= (
        SELECT COALESCE(MAX(generation), 0) FROM job_attempts WHERE job_id = ? AND state = 'ready' AND generation < ?
      )
      ORDER BY id
    `)
      .all(jobId, generation, jobId, generation)
      .map((row) => z.object({ text: z.string() }).parse(row).text);

    return said.length ? said.join("\n\n") : null;
  }

  private repositoryIdOf(jobId: string): string {
    const row = this.db.prepare("SELECT repository_id FROM jobs WHERE id = ?").get(jobId);

    return z.object({ repository_id: z.string() }).parse(row).repository_id;
  }

  /** Every real value the job has to do with, for masking what is reported. Never sent to a worker. */
  private valuesFor(jobId: string): string[] {
    return openEnvironment(this.db, this.secretKey, jobId).map((entry) => entry.value);
  }

  /**
   * What the job's agent and checks get: the repository's secrets, then the job's own variables over them. A value the
   * factory keeps is replaced by its stand-in, or left out when the job could not use one; it is never handed out.
   */
  private handover(
    jobId: string,
    attemptId: string,
    provider: AgentProvider,
  ): Pick<Lease, "environment" | "secretNames" | "proxy" | "withheld"> {
    const certificate = this.authorityDirectory ? authorityCertificate(this.authorityDirectory) : null;
    const environment: Record<string, string> = {};
    // Which of those are repository secrets: their values must not end up in a commit.
    const secretNames: string[] = [];
    const withheld: string[] = [];
    let standIns = false;

    for (const { name, value, protection, fromRepository } of openEnvironment(this.db, this.secretKey, jobId)) {
      if (protection && (!certificate || !canBeKept(value) || usesModelHost(provider, protection.hosts))) {
        withheld.push(name);
        continue;
      }

      standIns ||= protection !== null;
      // A protected entry was opened, so the key is set.
      environment[name] = protection ? standInFor(this.secretKey!, attemptId, name, value) : value;

      if (fromRepository) {
        secretNames.push(name);
      }
    }

    return {
      environment,
      secretNames,
      ...(standIns ? { proxy: { pass: jobPass(this.secretKey!, attemptId), certificate: certificate! } } : {}),
      ...(withheld.length ? { withheld } : {}),
    };
  }

  private repositoryFor(id: string): { repository: LeaseRepository; deliveryMode: DeliveryMode | null } | null {
    const row = this.db
      .prepare(`
      SELECT provider, owner, name, default_branch, delivery_mode, checks, playbook FROM repositories WHERE id = ?
    `)
      .get(id);

    if (!row) {
      return null;
    }

    const parsed = repositoryRow.parse(row);

    return {
      repository: {
        provider: parsed.provider,
        owner: parsed.owner,
        name: parsed.name,
        defaultBranch: parsed.default_branch,
        checks: checksOf(parsed.checks),
        playbook: parsed.playbook,
        knowledge: repositoryKnowledge(this.db, id),
      },
      deliveryMode: parsed.delivery_mode,
    };
  }

  private claimResult(result: ClaimOutcome): Lease | null {
    if (result.kind === "lost") {
      throw new LeaseLostError();
    }

    return result.kind === "claimed" ? result.lease : null;
  }

  heartbeat(input: z.input<typeof leaseInput>): number {
    const lease = leaseInput.parse(input);
    return this.transaction(() => this.heartbeatInside(lease));
  }

  private heartbeatInside(lease: z.output<typeof leaseInput>): number {
    const now = this.clock();
    const expiresAt = now + this.leaseMs;
    const result = this.db
      .prepare(`
      UPDATE job_attempts SET lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND worker_id = ? AND generation = ? AND lease_expires_at > ?
        AND state IN (${activeStates})
    `)
      .run(expiresAt, now, lease.attemptId, lease.workerId, lease.generation, now);

    if (result.changes !== 1) {
      throw new LeaseLostError();
    }

    return expiresAt;
  }

  heartbeatForCredential(
    credential: string,
    input: z.input<typeof workerLeaseInput>,
    notes: ProgressNotesInput = {},
  ): number {
    const lease = workerLeaseInput.parse(input);
    const parsed = notesInput.parse(notes);

    return this.transaction(() => {
      const worker = this.authenticatedWorker(credential);
      const full = { ...lease, workerId: worker.id };
      const expiresAt = this.heartbeatInside(full);
      this.addNotesInside(full, parsed);
      return expiresAt;
    });
  }

  /** Appends notes for the attempt, hiding any job variable value, and keeps at most maxNotesPerJob per job. */
  private addNotesInside(lease: z.output<typeof leaseInput>, notes: z.output<typeof notesInput>): void {
    const lines = [
      ...(notes.worker ?? []).map((text) => ({ source: "worker", text })),
      ...(notes.agent ?? []).map((text) => ({ source: "agent", text })),
    ];

    if (lines.length === 0) {
      return;
    }

    const attempt = this.activeAttempt(lease, this.clock());
    const secrets = this.valuesFor(attempt.job_id);
    const now = this.clock();

    for (const line of lines) {
      this.db
        .prepare("INSERT INTO job_notes (job_id, generation, source, text, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(attempt.job_id, attempt.generation, line.source, maskNote(line.text, secrets), now);
    }

    this.db
      .prepare(`
      DELETE FROM job_notes WHERE job_id = ? AND id NOT IN (
        SELECT id FROM job_notes WHERE job_id = ? ORDER BY id DESC LIMIT ${maxNotesPerJob}
      )
    `)
      .run(attempt.job_id, attempt.job_id);
  }

  reportState(input: z.input<typeof leaseInput>, next: "working" | "waiting" | "verifying" | "ready" | "failed"): Job {
    const lease = leaseInput.parse(input);
    const state = z.enum(["working", "waiting", "verifying", "ready", "failed"]).parse(next);
    return this.transaction(() => this.reportStateInside(lease, state, this.clock()));
  }

  reportForCredential(
    credential: string,
    input: z.input<typeof workerLeaseInput>,
    next: "working" | "waiting" | "verifying" | "ready" | "failed",
    delivery?: z.input<typeof deliveryReport>,
    notes: ProgressNotesInput = {},
    question?: string,
    review?: string,
    plan?: unknown,
    decisions?: unknown,
    reply?: string,
    secretRequest?: string[],
    timedOut = false,
    decision?: unknown,
  ): Job {
    const lease = workerLeaseInput.parse(input);
    const parsedNotes = notesInput.parse(notes);
    const state = z.enum(["working", "waiting", "verifying", "ready", "failed"]).parse(next);
    const report = delivery === undefined ? undefined : deliveryReport.parse(delivery);

    if (question !== undefined && state !== "waiting") {
      throw new z.ZodError([
        { code: "custom", path: ["question"], message: "A question needs the waiting state", input },
      ]);
    }

    if (report && state !== "ready" && state !== "failed") {
      throw new z.ZodError([{ code: "custom", path: ["delivery"], message: "Delivery needs a final state", input }]);
    }

    const parsedPlan = plan === undefined ? undefined : goalPlan.parse(plan);

    if (parsedPlan && state !== "ready") {
      throw new z.ZodError([{ code: "custom", path: ["plan"], message: "A plan needs the ready state", input }]);
    }

    const parsedDecisions = decisions === undefined ? undefined : agentDecisions.parse(decisions);

    if (parsedDecisions && state !== "ready") {
      throw new z.ZodError([{ code: "custom", path: ["decisions"], message: "Decisions need the ready state", input }]);
    }

    if (reply !== undefined && (state !== "ready" || parsedPlan)) {
      throw new z.ZodError([{ code: "custom", path: ["reply"], message: "A reply needs the ready state", input }]);
    }

    if (secretRequest !== undefined && question === undefined) {
      throw new z.ZodError([
        { code: "custom", path: ["secretRequest"], message: "Asking for variables needs a question", input },
      ]);
    }

    const wanted = z.array(environmentName).min(1).max(maxSecretRequest).optional().parse(secretRequest);

    if (review !== undefined && state !== "ready" && state !== "failed") {
      throw new z.ZodError([{ code: "custom", path: ["review"], message: "A review note needs a final state", input }]);
    }

    if (timedOut && state !== "failed") {
      throw new z.ZodError([
        { code: "custom", path: ["timedOut"], message: "Out of time needs the failed state", input },
      ]);
    }

    return this.transaction(() => {
      const worker = this.authenticatedWorker(credential);
      const full = { ...lease, workerId: worker.id };
      this.addNotesInside(full, parsedNotes);

      const run = this.leadRunOf(this.activeAttempt(full, this.clock()).job_id);

      if (decision !== undefined ? !run || state !== "ready" : run && state === "ready") {
        throw new z.ZodError([
          { code: "custom", path: ["decision"], message: "A decision is what a lead run ends with", input },
        ]);
      }

      if (timedOut) {
        this.db.prepare("UPDATE job_attempts SET timed_out = 1 WHERE id = ?").run(full.attemptId);
      }

      // The lead has its own rule for trying a run again.
      if (timedOut && !run && !this.wasInterruptedBefore(full)) {
        return this.tryAgainInside(full);
      }

      const job = this.reportStateInside(full, state, this.clock(), report);

      if (run && state === "ready") {
        new LeadStore(this.db, { now: this.now, secretKey: this.secretKey }).report(run.id, decision);
        this.movePlannerOn(job, ["done"]);

        return job;
      }

      if (question !== undefined) {
        const attempt = this.activeAttempt(full, this.clock());
        const secrets = this.valuesFor(attempt.job_id);

        if (wanted && !this.repositoryFor(this.repositoryIdOf(attempt.job_id))) {
          throw new z.ZodError([
            { code: "custom", path: ["secretRequest"], message: "The repository is not registered", input },
          ]);
        }

        this.db
          .prepare("INSERT INTO job_questions (job_id, generation, question, asked_at, secrets) VALUES (?, ?, ?, ?, ?)")
          .run(
            attempt.job_id,
            attempt.generation,
            maskNote(question, secrets),
            this.clock(),
            wanted ? JSON.stringify(wanted) : null,
          );
      }

      let decisionsKept = false;

      if (parsedPlan || reply !== undefined) {
        const row = this.db.prepare("SELECT id, new_project, design FROM goals WHERE planner_job_id = ?").get(job.id);

        if (!row) {
          throw new z.ZodError([{ code: "custom", path: ["plan"], message: "This job does not plan a goal", input }]);
        }

        const goal = z
          .object({ id: z.string(), new_project: z.number(), design: z.enum(["new", "existing"]).nullable() })
          .parse(row);
        const secrets = this.valuesFor(job.id);
        const unanswered = this.hasUnreadMessage(goal.id, lease.attemptId);

        if (parsedPlan) {
          // A new project has no repository to record decisions against yet, so they are kept with its plan.
          decisionsKept = goal.new_project === 1 && job.repositoryId === NEW_PROJECT_ID;
          const planId = this.db
            .prepare(`
            INSERT INTO goal_plans (goal_id, job_id, generation, plan, created_at, decisions) VALUES (?, ?, ?, ?, ?, ?)
          `)
            .run(
              goal.id,
              job.id,
              lease.generation,
              JSON.stringify(parsedPlan),
              this.clock(),
              decisionsKept && parsedDecisions?.length ? JSON.stringify(parsedDecisions) : null,
            ).lastInsertRowid;
          this.sealDesignInside(goal, job.id, lease.generation, Number(planId));
        }

        this.db
          .prepare(`
          INSERT INTO goal_messages (goal_id, author, text, created_at, agent)
          SELECT ?, 'planner', ?, ?, json_object('provider', provider, 'model', model, 'effort', effort)
          FROM jobs WHERE id = ?
        `)
          .run(
            goal.id,
            parsedPlan ? parsedPlan.summary : maskNote(reply!, secrets).slice(0, maxReply),
            this.clock(),
            job.id,
          );
        // Neither needs a code review, so the planner job is done; or queued again for a message it has not read.
        this.movePlannerOn(job, unanswered ? ["done", "queued"] : ["done"]);
      }

      if (parsedDecisions?.length && !decisionsKept) {
        const secrets = this.valuesFor(job.id);
        recordAgentDecisions(
          this.db,
          job,
          parsedDecisions.map((decision) => ({
            title: maskNote(decision.title, secrets).slice(0, 200),
            context: maskNote(decision.context, secrets).slice(0, 2_000),
            decision: maskNote(decision.decision, secrets).slice(0, 2_000),
            consequences: maskNote(decision.consequences, secrets).slice(0, 2_000),
          })),
          this.clock(),
        );
      }

      if (review?.trim()) {
        const secrets = this.valuesFor(job.id);
        this.db
          .prepare(
            "INSERT INTO job_review_notes (job_id, generation, kind, text, created_at) VALUES (?, ?, 'unsure', ?, ?)",
          )
          .run(job.id, lease.generation, maskNote(review.trim(), secrets).slice(0, 4_000), this.clock());
      }

      return job;
    });
  }

  /**
   * Makes the run's staged design the goal's next version. A pack that fails the checks is thrown away and noted in
   * the job's activity, but the plan stays: the person is simply not shown a design for it.
   */
  private sealDesignInside(
    goal: { id: string; design: "new" | "existing" | null },
    jobId: string,
    generation: number,
    planId: number,
  ): void {
    if (!goal.design) {
      return;
    }

    const staged = this.db
      .prepare("SELECT 1 FROM design_files WHERE job_id = ? AND generation = ? AND version IS NULL")
      .get(jobId, generation);

    // An existing repository without screens is planned without a design.
    if (!staged && goal.design === "existing") {
      return;
    }

    if (new DesignStore(this.db).seal(goal.id, jobId, generation, planId) === null) {
      this.db
        .prepare("INSERT INTO job_notes (job_id, generation, source, text, created_at) VALUES (?, ?, 'worker', ?, ?)")
        .run(jobId, generation, "The design pack was refused.", this.clock());
    }
  }

  /** Keeps one file of a designing planner's pack until its report makes the pack a version. */
  addDesignFileForCredential(
    credential: string,
    input: z.input<typeof workerLeaseInput>,
    path: string,
    bytes: Uint8Array,
  ): void {
    const lease = workerLeaseInput.parse(input);

    this.transaction(() => {
      const worker = this.authenticatedWorker(credential);
      const now = this.clock();
      const attempt = this.activeAttempt({ ...lease, workerId: worker.id }, now);
      const row = this.db
        .prepare("SELECT id FROM goals WHERE planner_job_id = ? AND design IS NOT NULL AND discussing = 0")
        .get(attempt.job_id);

      if (!row) {
        throw new NotDesigningError();
      }

      new DesignStore(this.db).stage(
        z.object({ id: z.string() }).parse(row).id,
        attempt.job_id,
        attempt.generation,
        path,
        bytes,
        now,
      );
    });
  }

  /**
   * Stores a proof file for the attempt. Text has job variable values hidden; an image cannot be masked, so
   * the playbook tells agents not to show secrets. A second file with the same name replaces the first.
   */
  addProofForCredential(
    credential: string,
    input: z.input<typeof workerLeaseInput>,
    proof: { name: string; kind: ProofKind; bytes: Uint8Array },
  ): string {
    const lease = workerLeaseInput.parse(input);
    const type = checkProof(proof.kind, proof.bytes);

    return this.transaction(() => {
      const worker = this.authenticatedWorker(credential);
      const now = this.clock();
      const attempt = this.activeAttempt({ ...lease, workerId: worker.id }, now);
      const secrets = this.valuesFor(attempt.job_id);
      const content =
        proof.kind === "text"
          ? Buffer.from(maskNote(new TextDecoder().decode(proof.bytes), secrets))
          : Buffer.from(proof.bytes);
      const id = randomUUID();

      this.db.prepare("DELETE FROM job_proofs WHERE created_at < ?").run(now - proofRetentionMs);
      this.db
        .prepare("DELETE FROM job_proofs WHERE job_id = ? AND generation = ? AND name = ?")
        .run(attempt.job_id, attempt.generation, proof.name);

      const count = z
        .object({ n: z.number() })
        .parse(
          this.db
            .prepare("SELECT COUNT(*) AS n FROM job_proofs WHERE job_id = ? AND generation = ?")
            .get(attempt.job_id, attempt.generation),
        ).n;

      if (count >= maxProofsPerAttempt) {
        throw new ProofLimitError();
      }

      this.db
        .prepare(`
        INSERT INTO job_proofs (id, job_id, generation, name, kind, type, size, content, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(id, attempt.job_id, attempt.generation, proof.name, proof.kind, type, content.byteLength, content, now);
      this.db
        .prepare(`
        DELETE FROM job_proofs WHERE job_id = ? AND id NOT IN (
          SELECT id FROM job_proofs WHERE job_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ${maxProofsPerJob}
        )
      `)
        .run(attempt.job_id, attempt.job_id);

      return id;
    });
  }

  /**
   * Records what the job's agent says about its limits. When the limit stopped the run, the job goes back to the queue
   * rather than failing.
   */
  reportLimitsForCredential(credential: string, input: z.input<typeof workerLeaseInput>, limits: AgentLimits): void {
    const lease = workerLeaseInput.parse(input);
    const parsed = agentLimits.parse(limits);

    this.transaction(() => {
      const worker = this.authenticatedWorker(credential);
      const now = this.clock();
      const attempt = this.activeAttempt({ ...lease, workerId: worker.id }, now);
      const job = this.job(attempt.job_id);
      recordLimits(this.db, job.provider, parsed, now);

      if (!parsed.reached) {
        return;
      }

      // The note goes in first: notes need the attempt to still be live.
      this.addNotesInside(
        { ...lease, workerId: worker.id },
        {
          worker: [
            "The agent's usage limit was reached. The job is back in the queue and starts again when it resets.",
          ],
        },
      );
      this.moveJob(this.moveJob(job, "interrupted"), "queued", true);
      this.db
        .prepare("UPDATE job_attempts SET state = 'interrupted', updated_at = ? WHERE id = ?")
        .run(now, attempt.id);
    });
  }

  /** Whether the attempt before this one was cut short too. */
  private wasInterruptedBefore(lease: z.output<typeof leaseInput>): boolean {
    const attempt = this.activeAttempt(lease, this.clock());

    return Boolean(
      this.db
        .prepare("SELECT 1 FROM job_attempts WHERE job_id = ? AND generation = ? AND state = 'interrupted'")
        .get(attempt.job_id, attempt.generation - 1),
    );
  }

  /** Puts a job whose agent ran out of time back in the queue. The next attempt carries on from what was saved. */
  private tryAgainInside(lease: z.output<typeof leaseInput>): Job {
    const now = this.clock();
    const attempt = this.activeAttempt(lease, now);
    this.addNotesInside(lease, {
      worker: [
        "The agent ran out of time. The job is back in the queue and carries on by itself, once, with twice as long.",
      ],
    });
    const job = this.moveJob(this.moveJob(this.job(attempt.job_id), "interrupted"), "queued", true);
    this.db.prepare("UPDATE job_attempts SET state = 'interrupted', updated_at = ? WHERE id = ?").run(now, attempt.id);

    return job;
  }

  /** Records what one agent run used. Capped per attempt so a faulty worker cannot fill the database. */
  addUsageForCredential(credential: string, input: z.input<typeof workerLeaseInput>, usage: RunUsage): void {
    const lease = workerLeaseInput.parse(input);
    const values = usageInput.parse(usage);

    this.transaction(() => {
      const worker = this.authenticatedWorker(credential);
      const attempt = this.activeAttempt({ ...lease, workerId: worker.id }, this.clock());
      const count = z
        .object({ n: z.number() })
        .parse(
          this.db
            .prepare("SELECT COUNT(*) AS n FROM job_usage WHERE job_id = ? AND generation = ?")
            .get(attempt.job_id, attempt.generation),
        ).n;

      if (count >= maxUsageRowsPerAttempt) {
        return;
      }

      this.db
        .prepare(`
        INSERT INTO job_usage (id, job_id, generation, provider, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, cost_usd, created_at)
        SELECT ?, id, ?, provider, ?, ?, ?, ?, ?, ? FROM jobs WHERE id = ?
      `)
        .run(
          randomUUID(),
          attempt.generation,
          values.inputTokens,
          values.outputTokens,
          values.cacheReadTokens,
          values.cacheWriteTokens,
          values.costUsd,
          this.clock(),
          attempt.job_id,
        );
    });
  }

  /**
   * The answer a person gave to this attempt's open question, once there is one. After a request for variables it
   * carries them too, read again so the ones just added are included.
   */
  answerForCredential(
    credential: string,
    input: z.input<typeof workerLeaseInput>,
  ): ({ answer: string } & Partial<Pick<Lease, "environment" | "secretNames" | "proxy" | "withheld">>) | null {
    const lease = workerLeaseInput.parse(input);

    return this.transaction(() => {
      const worker = this.authenticatedWorker(credential);
      const attempt = this.activeAttempt({ ...lease, workerId: worker.id }, this.clock());

      if (attempt.state !== "waiting") {
        return null;
      }

      const row = this.db
        .prepare(`
        SELECT answer, secrets FROM job_questions WHERE job_id = ? AND generation = ? ORDER BY id DESC LIMIT 1
      `)
        .get(attempt.job_id, attempt.generation);
      const found = row ? z.object({ answer: z.string().nullable(), secrets: z.string().nullable() }).parse(row) : null;

      if (!found || found.answer === null) {
        return null;
      }

      return {
        answer: found.answer,
        ...(found.secrets ? this.handover(attempt.job_id, attempt.id, this.providerOf(attempt.job_id)) : {}),
      };
    });
  }

  private providerOf(jobId: string): AgentProvider {
    return z.object({ provider }).parse(this.db.prepare("SELECT provider FROM jobs WHERE id = ?").get(jobId)).provider;
  }

  private reportStateInside(
    lease: z.output<typeof leaseInput>,
    state: "working" | "waiting" | "verifying" | "ready" | "failed",
    now: number,
    delivery?: DeliveryReport,
  ): Job {
    const attempt = this.activeAttempt(lease, now);
    const job = this.job(attempt.job_id);

    if (job.state !== attempt.state) {
      throw new Error("Job and attempt states do not match");
    }

    const moved = this.moveJob(job, state);
    this.db.prepare("UPDATE job_attempts SET state = ?, updated_at = ? WHERE id = ?").run(state, now, attempt.id);

    if (state === "ready") {
      // The request to fix conflicts has been answered, whether or not it worked.
      this.db.prepare("DELETE FROM conflict_fixes WHERE job_id = ?").run(attempt.job_id);
    }

    if (state === "ready") {
      this.db.prepare("DELETE FROM job_next_attempt WHERE job_id = ?").run(attempt.job_id);
    } else if (state === "failed") {
      // A request to start over waits for an attempt that really begins.
      this.db.prepare("DELETE FROM job_next_attempt WHERE job_id = ? AND mode = 'redeliver'").run(attempt.job_id);
    } else if (state === "working") {
      // From here the new attempt has its own branch, so anything after it carries on from that one.
      this.db.prepare("DELETE FROM job_next_attempt WHERE job_id = ? AND mode = 'start_over'").run(attempt.job_id);
    }

    if (delivery) {
      this.db
        .prepare(`
        INSERT OR REPLACE INTO job_deliveries (
          job_id, generation, status, branch, head_sha, pull_request_url, pull_request_number, detail, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(
          attempt.job_id,
          attempt.generation,
          delivery.status,
          delivery.branch,
          delivery.headSha,
          delivery.pullRequestUrl,
          delivery.pullRequestNumber,
          delivery.detail,
          now,
        );
    }

    // Where the lead agent reviews, its decision starts the merge.
    if (state === "ready" && delivery?.mergeWhenGreen && delivery.status === "pull_request_open") {
      this.db
        .prepare(`
        UPDATE job_deliveries SET merge_until = ? WHERE job_id = ? AND generation = ?
          AND EXISTS (SELECT 1 FROM job_attempts WHERE id = ? AND delivery_mode = 'auto_merge')
          AND NOT EXISTS (
            SELECT 1 FROM jobs j JOIN repositories r ON r.id = j.repository_id AND r.lead_enabled = 1
            WHERE j.id = job_deliveries.job_id
          )
      `)
        .run(now + mergeWaitMs, attempt.job_id, attempt.generation, attempt.id);
    }

    // Merging was the review: nobody is left to approve it.
    return state === "ready" && delivery?.status === "merged" ? this.moveJob(moved, "done", true) : moved;
  }

  /** Interrupt at most 100 expired attempts atomically; live leases are untouched. */
  recoverExpired(limit = expirySweepLimit): number {
    const batchSize = z.number().int().min(1).max(expirySweepLimit).parse(limit);
    return this.transaction(() => this.interruptExpired(this.clock(), batchSize));
  }

  close(): void {
    this.db.close();
  }

  private activeAttempt(lease: z.output<typeof leaseInput>, now: number): z.output<typeof attemptRow> {
    const row = this.db
      .prepare(`
      SELECT id, job_id, generation, worker_id, state, lease_expires_at FROM job_attempts
      WHERE id = ? AND worker_id = ? AND generation = ? AND lease_expires_at > ?
        AND state IN (${activeStates})
    `)
      .get(lease.attemptId, lease.workerId, lease.generation, now);

    if (!row) {
      throw new LeaseLostError();
    }

    return attemptRow.parse(row);
  }

  private authenticatedWorker(credential: string) {
    const worker = authenticateWorker(this.db, credential);

    if (!worker) {
      throw new WorkerAuthenticationError();
    }

    return worker;
  }

  private interruptExpired(now: number, limit = expirySweepLimit): number {
    const expired = this.db
      .prepare(`
      SELECT id, job_id, generation, worker_id, state, lease_expires_at FROM job_attempts
      WHERE lease_expires_at <= ? AND state IN (${activeStates})
      ORDER BY lease_expires_at, id LIMIT ?
    `)
      .all(now, limit)
      .map((row) => attemptRow.parse(row));

    for (const attempt of expired) {
      const job = this.job(attempt.job_id);

      if (job.state !== attempt.state) {
        throw new Error("Job and attempt states do not match");
      }

      this.moveJob(job, "interrupted");
      this.db
        .prepare("UPDATE job_attempts SET state = 'interrupted', updated_at = ? WHERE id = ?")
        .run(now, attempt.id);
    }

    return expired.length;
  }

  private job(id: string): Job {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);

    if (!row) {
      throw new Error("Job for attempt not found");
    }

    return toJob(row);
  }

  private moveJob(job: Job, next: JobState, automatic = false): Job {
    if (!canTransition(job.state, next)) {
      throw new InvalidJobTransitionError(job.state, next);
    }

    const version = job.version + 1;
    this.db.prepare("UPDATE jobs SET state = ?, version = ? WHERE id = ?").run(next, version, job.id);
    this.db
      .prepare(`
      INSERT INTO job_events (job_id, sequence, type, data, created_at)
      VALUES (?, ?, 'state_changed', ?, ?)
    `)
      .run(
        job.id,
        version,
        JSON.stringify({ from: job.state, to: next, ...(automatic ? { automatic: true } : {}) }),
        new Date(this.clock()).toISOString(),
      );

    return { ...job, state: next, version };
  }

  private clock(): number {
    return z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER - this.leaseMs)
      .parse(this.now());
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

/**
 * The stored material with each screenshot's bytes in base64, for the lease. One whose proof is gone, or no longer an
 * image the lead may be given, is named as not shown instead.
 */
function withImages(stored: StoredLeadMaterial, read: (proofId: string) => Uint8Array | null): LeadMaterial {
  const images: LeadMaterial["images"] = [];

  for (const image of stored.images) {
    const bytes = read(image.proofId);
    const data = bytes ? Buffer.from(bytes).toString("base64") : "";

    if (data && data.length <= maxLeadImageData) {
      images.push({ name: image.name, data });
    }
  }

  return withoutImages(
    { ...stored, images },
    stored.images.filter((image) => !images.some((given) => given.name === image.name)).map((image) => image.name),
  );
}
