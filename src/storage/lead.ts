import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { effectiveDeliveryMode } from "../delivery/policy.ts";
import { agentChoice } from "../jobs/model.ts";
import {
  type LeadAction,
  type LeadKind,
  leadDecision,
  leadKinds,
  leadLimits,
  type StoredLeadMaterial,
  type StoredLeadMaterialInput,
  stopNames,
  storedLeadMaterial,
} from "../lead/decision.ts";
import type { StopMatch } from "../lead/stops.ts";
import { maskNote } from "../progress/notes.ts";
import { inTransaction, openDatabase } from "./database.ts";
import { openEnvironment } from "./environment.ts";
import { GoalStore } from "./goals.ts";
import { JobStore } from "./jobs.ts";
import { type LeadWork, leadWork, ownerActedAt, repliedSince } from "./lead-needs.ts";
import { addLeadAlert, type LeadAlert } from "./notifications.ts";
import { leadAgentOf } from "./repositories.ts";
import { readSettings } from "./settings.ts";

// What the lead agent was asked, what it decided, and what waits for the owner.

/** The job or goal a decision is about. */
export type LeadSubject = { jobId: string } | { goalId: string };

export type LeadSettings = { paused: boolean; runsPerDay: number };
export type LeadAgent = z.output<typeof agentChoice>;

export type LeadRunInput = {
  subject: LeadSubject;
  kind: LeadKind;
  version: number;
  generation?: number;
  headSha?: string;
  material: StoredLeadMaterialInput;
};

export type LeadRun = {
  id: string;
  // The run's own job, which the worker claims. Not the job it is about.
  jobId: string;
  subject: LeadSubject;
  kind: LeadKind;
  version: number;
  generation: number | null;
  headSha: string | null;
  material: StoredLeadMaterial;
  state: "queued" | "reported" | "applied" | "dropped" | "failed";
  decision: unknown;
  createdAt: number;
};

export type LeadQuestion = {
  subject: LeadSubject;
  kind: LeadKind;
  stops?: StopMatch["stop"][];
  matches?: StopMatch[];
  // The stops the lead raised itself, and what they were raised about. An Allow covers them there and nowhere else.
  judged?: StopMatch["stop"][];
  about?: string;
  // It asks whether to merge although these checks failed, or none ran. The answer then counts for that on that commit.
  unchecked?: string[];
  question: string;
  recommendation?: string;
  reason: string;
};

export type LeadItem = {
  id: string;
  subject: LeadSubject;
  kind: LeadKind;
  stops: StopMatch["stop"][];
  matches: StopMatch[];
  question: string;
  recommendation: string | null;
  reason: string;
  state: "open" | "allowed" | "replied" | "closed";
  reply: string | null;
  createdAt: number;
};

/** An open item with what the dashboard shows around it. */
export type WaitingItem = LeadItem & {
  title: string;
  jobNumber: number | null;
  repositoryId: string;
  // The agent asks for variables, which are added on the job itself.
  secrets: boolean;
  // The goal whose planner asks, when the job is a planner's.
  plannerOf: string | null;
  // A plan that waits only because the owner wrote to its planner.
  canHandOver: boolean;
};

/** A decision that was carried out, as the dashboard shows it. */
export type LeadNote = {
  id: string;
  action: LeadAction | "merge_gave_up";
  reason: string;
  // The feedback, answer or guidance that went with it.
  text: string | null;
  decidedAt: number;
};

export type LeadCounts = { sendBacks: number; planChanges: number; retries: number; mergeGiveUps: number };

export class LeadUnavailableError extends Error {
  constructor() {
    super("The lead agent needs a GitHub repository that merges by itself. Set its delivery to merge first.");
    this.name = "LeadUnavailableError";
  }
}

export class LeadItemError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeadItemError";
  }
}

const dayMs = 24 * 60 * 60_000;
const stop = z.enum(stopNames);
const stopMatch = z.object({ stop, path: z.string(), line: z.string() });
const json = <T extends z.ZodType>(schema: T) =>
  z
    .string()
    .transform((text) => JSON.parse(text) as unknown)
    .pipe(schema);
const subjectColumns = { subject_job_id: z.string().nullable(), subject_goal_id: z.string().nullable() };
const runRow = z.object({
  id: z.string(),
  job_id: z.string(),
  ...subjectColumns,
  kind: z.enum(leadKinds),
  version: z.number().int(),
  generation: z.number().int().nullable(),
  head_sha: z.string().nullable(),
  material: json(storedLeadMaterial),
  state: z.enum(["queued", "reported", "applied", "dropped", "failed"]),
  decision: json(z.unknown()).nullable(),
  created_at: z.number().int(),
});
const itemRow = z.object({
  id: z.string(),
  ...subjectColumns,
  kind: z.enum(leadKinds),
  stops: json(z.array(stop)),
  matches: json(z.array(stopMatch)),
  question: z.string(),
  recommendation: z.string().nullable(),
  reason: z.string(),
  state: z.enum(["open", "allowed", "replied", "closed"]),
  reply: z.string().nullable(),
  created_at: z.number().int(),
});

export const subjectKey = (subject: LeadSubject): string =>
  "jobId" in subject ? `job:${subject.jobId}` : `goal:${subject.goalId}`;

function subjectOf(row: { subject_job_id: string | null; subject_goal_id: string | null }): LeadSubject {
  return row.subject_job_id ? { jobId: row.subject_job_id } : { goalId: row.subject_goal_id! };
}

function toRun(value: unknown): LeadRun {
  const row = runRow.parse(value);

  return {
    id: row.id,
    jobId: row.job_id,
    subject: subjectOf(row),
    kind: row.kind,
    version: row.version,
    generation: row.generation,
    headSha: row.head_sha,
    material: row.material,
    state: row.state,
    decision: row.decision,
    createdAt: row.created_at,
  };
}

function toItem(value: unknown): LeadItem {
  const row = itemRow.parse(value);

  return {
    id: row.id,
    subject: subjectOf(row),
    kind: row.kind,
    stops: row.stops,
    matches: row.matches,
    question: row.question,
    recommendation: row.recommendation,
    reason: row.reason,
    state: row.state,
    reply: row.reply,
    createdAt: row.created_at,
  };
}

export class LeadStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly secretKey: Buffer | undefined;

  /** With an open connection instead of a path, its changes are part of the caller's transaction. */
  constructor(source: string | DatabaseSync, options: { now?: () => number; secretKey?: Buffer } = {}) {
    this.db = typeof source === "string" ? openDatabase(source) : source;
    this.now = options.now ?? Date.now;
    this.secretKey = options.secretKey;
  }

  settings(): LeadSettings {
    const row = z
      .object({ paused: z.number(), runs_per_day: z.number().int() })
      .parse(this.db.prepare("SELECT paused, runs_per_day FROM lead_settings WHERE id = 1").get());

    return { paused: row.paused === 1, runsPerDay: row.runs_per_day };
  }

  setSettings(input: Partial<LeadSettings>): LeadSettings {
    const value = z
      .object({ paused: z.boolean().optional(), runsPerDay: z.number().int().min(1).max(1_000).optional() })
      .strict()
      .parse(input);
    this.db
      .prepare(
        "UPDATE lead_settings SET paused = COALESCE(?, paused), runs_per_day = COALESCE(?, runs_per_day) WHERE id = 1",
      )
      .run(value.paused === undefined ? null : Number(value.paused), value.runsPerDay ?? null);

    return this.settings();
  }

  repository(id: string): { enabled: boolean; agent: LeadAgent | null } {
    const row = z
      .object({
        lead_enabled: z.number(),
        lead_provider: z.string().nullable(),
        lead_model: z.string().nullable(),
        lead_effort: z.string().nullable(),
      })
      .parse(
        this.db
          .prepare("SELECT lead_enabled, lead_provider, lead_model, lead_effort FROM repositories WHERE id = ?")
          .get(id),
      );

    return {
      enabled: row.lead_enabled === 1,
      agent: leadAgentOf(row),
    };
  }

  /** Leaving `agent` out keeps the one chosen before; null goes back to the default. */
  setRepository(id: string, input: { enabled: boolean; agent?: z.input<typeof agentChoice> | null }): void {
    const agent = input.agent ? agentChoice.parse(input.agent) : input.agent;

    this.transaction(() => {
      if (input.enabled && !this.canLead(id)) {
        throw new LeadUnavailableError();
      }

      if (input.enabled) {
        // A merge that already waits for checks was never reviewed. One the owner approved stays theirs.
        this.db
          .prepare(`
          UPDATE job_deliveries SET merge_until = NULL, detail = 'The lead agent reviews this before it merges.'
          WHERE approved = 0 AND merge_until IS NOT NULL AND status = 'pull_request_open'
            AND job_id IN (
              SELECT j.id FROM jobs j JOIN repositories r ON r.id = j.repository_id
              WHERE r.id = ? AND r.lead_enabled = 0
            )
        `)
          .run(id);
      }

      this.db.prepare("UPDATE repositories SET lead_enabled = ? WHERE id = ?").run(input.enabled ? 1 : 0, id);

      if (agent !== undefined) {
        this.db
          .prepare("UPDATE repositories SET lead_provider = ?, lead_model = ?, lead_effort = ? WHERE id = ?")
          .run(agent?.provider ?? null, agent?.model ?? null, agent?.effort ?? null, id);
      }
    });
  }

  private canLead(id: string): boolean {
    const row = this.db
      .prepare("SELECT provider, delivery_mode FROM repositories WHERE id = ? AND removed = 0")
      .get(id);

    if (!row) {
      return false;
    }

    const { provider, delivery_mode } = z
      .object({
        provider: z.enum(["github", "bitbucket"]),
        delivery_mode: z.enum(["manual", "open_pr", "auto_merge"]).nullable(),
      })
      .parse(row);

    return (
      provider === "github" &&
      effectiveDeliveryMode(readSettings(this.db).deliveryMode, delivery_mode, provider) === "auto_merge"
    );
  }

  /** Days are counted in UTC. */
  runsLeftToday(): number {
    const start = Math.floor(this.now() / dayMs) * dayMs;
    const { used } = z
      .object({ used: z.number() })
      .parse(this.db.prepare("SELECT COUNT(*) AS used FROM lead_runs WHERE created_at >= ?").get(start));

    return Math.max(0, this.settings().runsPerDay - used);
  }

  /** Queues a run. Null when one is already open for the subject, or the lead is paused, off or out of runs today. */
  queueRun(input: LeadRunInput): string | null {
    const material = storedLeadMaterial.parse(input.material);
    const key = subjectKey(input.subject);

    return this.transaction(() => {
      const repository = this.repositoryOf(input.subject);

      if (
        !repository ||
        !this.repository(repository).enabled ||
        this.settings().paused ||
        this.runsLeftToday() === 0 ||
        this.db.prepare("SELECT 1 FROM lead_runs WHERE subject = ? AND state IN ('queued', 'reported')").get(key)
      ) {
        return null;
      }

      const id = randomUUID();
      const jobId = this.insertRunJob(repository, input.kind, material.title);
      this.db
        .prepare(`
        INSERT INTO lead_runs (id, job_id, subject, subject_job_id, subject_goal_id, kind, version, generation, head_sha,
          material, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(
          id,
          jobId,
          key,
          "jobId" in input.subject ? input.subject.jobId : null,
          "goalId" in input.subject ? input.subject.goalId : null,
          input.kind,
          input.version,
          input.generation ?? null,
          input.headSha ?? null,
          JSON.stringify(this.masked(jobId, material)),
          this.now(),
        );

      return id;
    });
  }

  /** Hides the values of the repository's secrets in everything the lead is given and everything it writes. */
  private masked<T>(jobId: string, value: T): T {
    const secrets = this.secretKey ? openEnvironment(this.db, this.secretKey, jobId).map((entry) => entry.value) : [];
    const mask = (part: unknown): unknown =>
      typeof part === "string"
        ? maskNote(part, secrets)
        : Array.isArray(part)
          ? part.map(mask)
          : part && typeof part === "object"
            ? Object.fromEntries(Object.entries(part).map(([name, inner]) => [name, mask(inner)]))
            : part;

    return secrets.length ? (mask(value) as T) : value;
  }

  private insertRunJob(repositoryId: string, kind: LeadKind, title: string): string {
    const id = randomUUID();
    const createdAt = new Date(this.now()).toISOString();
    const agent = this.repository(repositoryId).agent ?? {
      provider: readSettings(this.db).enabledProviders[0] ?? ("claude" as const),
      model: undefined,
      effort: undefined,
    };
    this.db
      .prepare(`
      INSERT INTO jobs (id, repository_id, title, description, provider, worker_id, change_type, state, version,
        created_at, held, goal_id, model, effort, lead)
      VALUES (?, ?, ?, '', ?, NULL, 'chore', 'queued', 1, ?, 0, NULL, ?, ?, 1)
    `)
      .run(
        id,
        repositoryId,
        `Lead ${kind}: ${title}`.slice(0, 300),
        agent.provider,
        createdAt,
        agent.model ?? null,
        agent.effort ?? null,
      );
    this.db
      .prepare("INSERT INTO job_events (job_id, sequence, type, data, created_at) VALUES (?, 1, 'created', 'null', ?)")
      .run(id, createdAt);

    return id;
  }

  private repositoryOf(subject: LeadSubject): string | null {
    const row =
      "jobId" in subject
        ? this.db.prepare("SELECT repository_id FROM jobs WHERE id = ?").get(subject.jobId)
        : this.db.prepare("SELECT repository_id FROM goals WHERE id = ?").get(subject.goalId);

    return row ? z.object({ repository_id: z.string() }).parse(row).repository_id : null;
  }

  run(id: string): LeadRun | null {
    const row = this.db.prepare("SELECT * FROM lead_runs WHERE id = ?").get(id);

    return row ? toRun(row) : null;
  }

  /** Keeps what a run decided, until it is carried out. Only once, and only in the form its kind allows. */
  report(id: string, decision: unknown): void {
    const run = this.run(id);

    if (run) {
      this.db
        .prepare("UPDATE lead_runs SET state = 'reported', decision = ? WHERE id = ? AND state = 'queued'")
        .run(JSON.stringify(this.masked(run.jobId, leadDecision(run.kind).parse(decision))), id);
    }
  }

  /** Decisions that wait to be carried out, oldest first. */
  reported(): LeadRun[] {
    return this.db
      .prepare("SELECT * FROM lead_runs WHERE state = 'reported' ORDER BY created_at, rowid")
      .all()
      .map(toRun);
  }

  /** Ends a run that cannot come to anything, and asks the owner in its place. */
  giveUp(id: string, reason: string): void {
    this.transaction(() => {
      const run = this.run(id)!;
      this.ask({
        subject: run.subject,
        kind: run.kind,
        question: "The lead agent could not come to a decision. Please decide here.",
        reason,
      });
      this.settleRun(id, "failed");
    });
  }

  /** A run that failed is tried once more. After that the owner is asked. */
  retryFailedRuns(): void {
    const jobs = new JobStore(this.db);
    const failed = this.db
      .prepare(`
      SELECT l.id, j.id AS job_id, j.version, j.state = 'stopped' AS stopped,
        (SELECT COUNT(*) FROM job_events WHERE job_id = j.id AND json_extract(data, '$.step') = 'retry') AS retries
      FROM lead_runs l JOIN jobs j ON j.id = l.job_id
      WHERE l.state = 'queued' AND j.state IN ('failed', 'interrupted', 'stopped')
    `)
      .all()
      .map((row) =>
        z
          .object({
            id: z.string(),
            job_id: z.string(),
            version: z.number().int(),
            stopped: z.number(),
            retries: z.number().int(),
          })
          .parse(row),
      );

    for (const run of failed) {
      if (run.stopped || run.retries >= leadLimits.tries - 1) {
        this.giveUp(run.id, run.stopped ? "Its run was stopped." : "Its run failed twice.");
      } else {
        jobs.requeue(run.job_id, run.version, "retry");
      }
    }
  }

  /**
   * Stops runs about a job or plan that has changed since, or that the lead may no longer decide on, so they spend
   * nothing more. Where the lead is off or paused, the merges it started are cancelled too.
   */
  standDown(): void {
    const { paused } = this.settings();

    this.transaction(() => {
      const stale = this.db
        .prepare(`
        SELECT l.id, j.id AS job_id, j.version, j.state FROM lead_runs l
        JOIN jobs j ON j.id = l.job_id JOIN repositories r ON r.id = j.repository_id
        WHERE l.state IN ('queued', 'reported') AND (? OR r.lead_enabled = 0 OR l.version <> COALESCE(
          (SELECT version FROM jobs WHERE id = l.subject_job_id),
          (SELECT p.version FROM goals g JOIN jobs p ON p.id = g.planner_job_id WHERE g.id = l.subject_goal_id)
        ))
      `)
        .all(paused ? 1 : 0)
        .map((row) =>
          z.object({ id: z.string(), job_id: z.string(), version: z.number().int(), state: z.string() }).parse(row),
        );

      for (const run of stale) {
        if (["queued", "claimed", "working", "waiting", "verifying"].includes(run.state)) {
          new JobStore(this.db).transitionManually(run.job_id, run.version, "stopped");
        }
        this.settleRun(run.id, "dropped");
      }

      const merges = this.db
        .prepare(`
        UPDATE job_deliveries SET merge_until = NULL, detail = 'The lead agent is off, so this waits for you.'
        WHERE lead_merge = 1 AND merge_until IS NOT NULL AND (? OR EXISTS (
          SELECT 1 FROM jobs j JOIN repositories r ON r.id = j.repository_id
          WHERE j.id = job_deliveries.job_id AND r.lead_enabled = 0
        ))
        RETURNING job_id
      `)
        .all(paused ? 1 : 0);

      for (const row of merges) {
        this.db
          .prepare("UPDATE jobs SET version = version + 1 WHERE id = ?")
          .run(z.object({ job_id: z.string() }).parse(row).job_id);
      }
    });
  }

  settleRun(id: string, state: "applied" | "dropped" | "failed", action?: LeadAction | "merge_gave_up"): void {
    this.db
      .prepare("UPDATE lead_runs SET state = ?, action = ?, decided_at = ? WHERE id = ?")
      .run(state, action ?? null, this.now(), id);
  }

  /** What waits for a decision right now, and what code does about it alone. */
  work(): LeadWork {
    return this.settings().paused
      ? { needs: [], steps: [], questions: [] }
      : leadWork(this.db, this.now(), (subject) => this.counts(subject).mergeGiveUps);
  }

  /** The job a subject's versions are counted on: the job itself, or the goal's planner. */
  private versioned(subject: LeadSubject): { id: string; version: number } | null {
    const row =
      "jobId" in subject
        ? this.db.prepare("SELECT id, version FROM jobs WHERE id = ?").get(subject.jobId)
        : this.db
            .prepare("SELECT p.id, p.version FROM goals g JOIN jobs p ON p.id = g.planner_job_id WHERE g.id = ?")
            .get(subject.goalId);

    return row ? z.object({ id: z.string(), version: z.number().int() }).parse(row) : null;
  }

  /** What the lead did to a subject since the owner last acted on it or answered about it. */
  counts(subject: LeadSubject): LeadCounts {
    const key = subjectKey(subject);
    const job = this.versioned(subject);
    const since = job ? ownerActedAt(this.db, job.id) : 0;
    const rows = this.db
      .prepare(`
      SELECT action, COUNT(*) AS n FROM lead_runs
      WHERE subject = ? AND state = 'applied' AND action IS NOT NULL AND version >= ?
        AND decided_at > COALESCE((SELECT at FROM lead_resets WHERE subject = ?), 0)
      GROUP BY action
    `)
      .all(key, since, key)
      .map((row) => z.object({ action: z.string(), n: z.number() }).parse(row));
    const of = (action: string) => rows.find((row) => row.action === action)?.n ?? 0;

    return {
      sendBacks: of("send_back"),
      planChanges: of("change"),
      retries: of("retry"),
      mergeGiveUps: of("merge_gave_up"),
    };
  }

  resetCounts(subject: LeadSubject): void {
    this.db
      .prepare(
        "INSERT INTO lead_resets (subject, at) VALUES (?, ?) ON CONFLICT (subject) DO UPDATE SET at = excluded.at",
      )
      .run(subjectKey(subject), this.now());
  }

  /** Puts a question on the owner's list. A subject has one at a time, so a second gives back the first. */
  ask(input: LeadQuestion): string {
    const key = subjectKey(input.subject);

    return this.transaction(() => {
      const open = this.db.prepare("SELECT id FROM lead_items WHERE subject = ? AND state = 'open'").get(key);

      if (open) {
        return z.object({ id: z.string() }).parse(open).id;
      }

      const id = randomUUID();
      this.db
        .prepare(`
        INSERT INTO lead_items (id, subject, subject_job_id, subject_goal_id, kind, stops, matches, judged, about,
          question, recommendation, reason, version, created_at, unchecked)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(
          id,
          key,
          "jobId" in input.subject ? input.subject.jobId : null,
          "goalId" in input.subject ? input.subject.goalId : null,
          input.kind,
          JSON.stringify(input.stops ?? []),
          JSON.stringify(input.matches ?? []),
          // Raised by the lead unless the caller says otherwise; lines the rules matched are kept by themselves.
          JSON.stringify(input.judged ?? (input.matches?.length ? [] : (input.stops ?? []))),
          input.about ?? this.aboutOf(input.subject, input.kind, null),
          input.question.slice(0, 4_000),
          input.recommendation?.slice(0, 1_000) ?? null,
          input.reason.slice(0, 1_000),
          this.versioned(input.subject)?.version ?? 0,
          this.now(),
          input.unchecked ? JSON.stringify(input.unchecked) : null,
        );
      // A planner's question is about its goal's plan.
      const goalId = "goalId" in input.subject ? input.subject.goalId : this.plannedBy(input.subject.jobId);
      this.alert(
        goalId ? "needs_you_plan" : "needs_you_job",
        id,
        goalId ?? ("jobId" in input.subject ? input.subject.jobId : undefined),
      );

      return id;
    });
  }

  private plannedBy(jobId: string): string | null {
    const row = this.db.prepare("SELECT id FROM goals WHERE planner_job_id = ?").get(jobId);

    return row ? z.object({ id: z.string() }).parse(row).id : null;
  }

  /** What waits for the owner, oldest first. */
  items(): LeadItem[] {
    return this.db
      .prepare("SELECT * FROM lead_items WHERE state = 'open' ORDER BY created_at, rowid")
      .all()
      .map(toItem);
  }

  /** The same, with the title and number of what each is about. */
  waiting(): WaitingItem[] {
    const about = this.db.prepare(`
      SELECT COALESCE(p.title, j.title, g.title) AS title, CASE WHEN p.id IS NULL THEN j.number END AS number,
        COALESCE(j.repository_id, g.repository_id) AS repository_id, p.id AS planner_of,
        i.kind = 'question' AND (
          SELECT secrets FROM job_questions WHERE job_id = j.id ORDER BY id DESC LIMIT 1
        ) IS NOT NULL AS secrets,
        i.kind = 'plan' AND i.stops = '[]' AND g.new_project = 0 AND g.discussing = 0 AND g.product = 0 AND EXISTS (
          SELECT 1 FROM goal_messages m WHERE m.goal_id = g.id AND m.author = 'you' AND m.by_lead = 0
            AND m.id > g.handed_over_after
        ) AS can_hand_over
      FROM lead_items i LEFT JOIN jobs j ON j.id = i.subject_job_id LEFT JOIN goals g ON g.id = i.subject_goal_id
      LEFT JOIN goals p ON p.planner_job_id = j.id
      WHERE i.id = ?
    `);

    return this.items().map((item) => {
      const row = z
        .object({
          title: z.string(),
          number: z.number().int().nullable(),
          repository_id: z.string(),
          planner_of: z.string().nullable(),
          secrets: z.number(),
          can_hand_over: z.number().nullable(),
        })
        .parse(about.get(item.id));

      return {
        ...item,
        title: row.title,
        jobNumber: row.number,
        repositoryId: row.repository_id,
        secrets: row.secrets === 1,
        plannerOf: row.planner_of,
        canHandOver: row.can_hand_over === 1,
      };
    });
  }

  /** What the lead decided about a job or goal, newest first. */
  decisions(subject: LeadSubject): LeadNote[] {
    return this.db
      .prepare(`
      SELECT id, action, decision, decided_at FROM lead_runs
      WHERE subject = ? AND state = 'applied' AND action IS NOT NULL AND decision IS NOT NULL
      ORDER BY decided_at DESC, rowid DESC LIMIT 20
    `)
      .all(subjectKey(subject))
      .map((value) => {
        const row = z
          .object({
            id: z.string(),
            action: z.custom<LeadNote["action"]>((action) => typeof action === "string"),
            decision: json(z.object({ reason: z.string(), text: z.string().optional() })),
            decided_at: z.number().int(),
          })
          .parse(value);

        return {
          id: row.id,
          action: row.action,
          reason: row.decision.reason,
          text: row.decision.text ?? null,
          decidedAt: row.decided_at,
        };
      });
  }

  /** Tells the owner that something happened. The same `key` is told once. */
  alert(status: LeadAlert, key: string, subjectId?: string, at = new Date(this.now()).toISOString()): void {
    addLeadAlert(this.db, { status, key, at, ...(subjectId ? { subjectId } : {}) });
  }

  /** The agents of queued runs that have reached their usage limit. */
  waitingForLimit(): string[] {
    return this.db
      .prepare(`
      SELECT DISTINCT j.provider FROM lead_runs l JOIN jobs j ON j.id = l.job_id AND j.state = 'queued'
      JOIN agent_limits a ON a.provider = j.provider AND a.paused_until > ?
      WHERE l.state = 'queued'
    `)
      .all(this.now())
      .map((row) => z.object({ provider: z.string() }).parse(row).provider);
  }

  /** Whether the owner was told something of this kind since then. */
  alertedSince(status: LeadAlert, since: number): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM notification_outbox WHERE status = ? AND occurred_at >= ?")
        .get(status, new Date(since).toISOString()),
    );
  }

  /** What the owner replied or allowed on a subject, oldest first. */
  answered(subject: LeadSubject): LeadItem[] {
    return this.db
      .prepare(
        "SELECT * FROM lead_items WHERE subject = ? AND state IN ('allowed', 'replied') ORDER BY created_at, rowid",
      )
      .all(subjectKey(subject))
      .map(toItem);
  }

  item(id: string): LeadItem | null {
    const row = this.db.prepare("SELECT * FROM lead_items WHERE id = ?").get(id);

    return row ? toItem(row) : null;
  }

  /** The owner lets through what this item showed. The only thing that clears a stop. */
  allow(id: string): LeadItem {
    return this.settleItem(id, "allowed", null);
  }

  /**
   * The owner's words. An agent's question is answered with them; anything else the lead looks at again, with them as
   * guidance. They are never read as permission.
   */
  reply(id: string, text: string): LeadItem {
    const words = z.string().trim().min(1).max(4_000).parse(text);

    return this.transaction(() => {
      const item = this.settleItem(id, "replied", words);

      if ("goalId" in item.subject) {
        this.replyAboutPlan(item.subject.goalId, words);
      } else if (item.kind === "question") {
        new JobStore(this.db).answer(item.subject.jobId, words);
      }

      return item;
    });
  }

  private replyAboutPlan(goalId: string, words: string): void {
    const goal = z
      .object({ new_project: z.number(), discussing: z.number(), product: z.number() })
      .parse(this.db.prepare("SELECT new_project, discussing, product FROM goals WHERE id = ?").get(goalId));

    // The lead may not decide on these, so the words are for the planner.
    if (goal.new_project || goal.discussing || goal.product) {
      new GoalStore(this.db).say(goalId, words, this.now());
    } else {
      this.markHandedOver(goalId);
    }
  }

  /** Whether the owner's latest words about this subject still wait for the lead to look. */
  replied(subject: LeadSubject, version: number): boolean {
    return repliedSince(this.db, subjectKey(subject), version);
  }

  private settleItem(id: string, state: "allowed" | "replied", reply: string | null): LeadItem {
    return this.transaction(() => {
      const item = this.item(id);

      if (!item) {
        throw new LeadItemError("This question does not exist");
      }
      if (item.state !== "open") {
        throw new LeadItemError("This question was already settled");
      }
      if (state === "allowed" && item.stops.length === 0) {
        throw new LeadItemError("There is nothing to allow here; reply instead");
      }

      this.db
        .prepare("UPDATE lead_items SET state = ?, reply = ?, closed_at = ? WHERE id = ?")
        .run(state, reply, this.now(), id);
      this.resetCounts(item.subject);

      return this.item(id)!;
    });
  }

  /** The owner acted on the subject itself, so its question is settled. */
  closeItemsFor(subject: LeadSubject): void {
    this.db
      .prepare("UPDATE lead_items SET state = 'closed', closed_at = ? WHERE subject = ? AND state = 'open'")
      .run(this.now(), subjectKey(subject));
  }

  /** Closes the questions the owner settled by acting on the job or plan itself, and those of a lead that is off. */
  closeSettled(): void {
    this.db
      .prepare(`
      UPDATE lead_items SET state = 'closed', closed_at = ? WHERE state = 'open' AND (
        EXISTS (
          SELECT 1 FROM jobs j JOIN repositories r ON r.id = j.repository_id WHERE j.id = subject_job_id AND (
            j.version <> lead_items.version OR j.archived = 1 OR r.lead_enabled = 0
            OR (lead_items.kind = 'review' AND (
              SELECT status FROM job_deliveries WHERE job_id = j.id ORDER BY generation DESC LIMIT 1
            ) = 'merged')
            OR (lead_items.kind = 'question' AND (
              SELECT answer FROM job_questions WHERE job_id = j.id ORDER BY id DESC LIMIT 1
            ) IS NOT NULL)
          )
        )
        OR EXISTS (
          SELECT 1 FROM goals g JOIN jobs p ON p.id = g.planner_job_id JOIN repositories r ON r.id = g.repository_id
          WHERE g.id = subject_goal_id
            AND (p.version <> lead_items.version OR g.state <> 'draft' OR g.archived = 1 OR r.lead_enabled = 0)
        )
      )
    `)
      .run(this.now());
  }

  /** Lets the lead decide on a plan the owner has written to the planner about. A later message takes it back. */
  handOver(goalId: string): void {
    this.transaction(() => {
      this.markHandedOver(goalId);
      this.closeItemsFor({ goalId });
      this.resetCounts({ goalId });
    });
  }

  private markHandedOver(goalId: string): void {
    this.db
      .prepare(`
      UPDATE goals SET handed_over_after = COALESCE((SELECT MAX(id) FROM goal_messages WHERE goal_id = goals.id), 0)
      WHERE id = ?
    `)
      .run(goalId);
  }

  /** Everything the owner has allowed on this subject. */
  allowedFor(subject: LeadSubject): { stops: StopMatch["stop"][]; matches: StopMatch[] } {
    const items = this.db
      .prepare("SELECT * FROM lead_items WHERE subject = ? AND state = 'allowed' ORDER BY created_at, rowid")
      .all(subjectKey(subject))
      .map(toItem);

    return {
      stops: [...new Set(items.flatMap((item) => item.stops))],
      matches: items.flatMap((item) => item.matches),
    };
  }

  /** What a decision is about, as far as an Allow goes: the commit, or the question, plan or attempt as it stands. */
  aboutOf(subject: LeadSubject, kind: LeadKind, headSha: string | null): string {
    if (headSha) {
      return `commit:${headSha}`;
    }

    const [query, id] =
      "goalId" in subject
        ? kind === "plan"
          ? ["SELECT MAX(id) AS id FROM goal_plans WHERE goal_id = ?", subject.goalId]
          : [
              `SELECT MAX(generation) AS id FROM job_attempts
               WHERE job_id = (SELECT planner_job_id FROM goals WHERE id = ?)`,
              subject.goalId,
            ]
        : kind === "question"
          ? ["SELECT MAX(id) AS id FROM job_questions WHERE job_id = ?", subject.jobId]
          : ["SELECT MAX(generation) AS id FROM job_attempts WHERE job_id = ?", subject.jobId];
    const found = z.object({ id: z.number().nullable() }).parse(this.db.prepare(query).get(id));

    return `${kind}:${found.id ?? 0}`;
  }

  /**
   * Where the stops on this subject stand: those the owner allowed for exactly `about`, whether the fixed rules or the
   * lead raised them, and those the lead raised that were answered in words for this kind of decision and have not been
   * allowed since.
   */
  judgements(subject: LeadSubject, kind: LeadKind, about: string) {
    const items = this.db
      .prepare(`
      SELECT kind, about, state, stops, judged FROM lead_items
      WHERE subject = ? AND state IN ('allowed', 'replied') ORDER BY created_at, rowid
    `)
      .all(subjectKey(subject))
      .map((row) =>
        z
          .object({
            kind: z.enum(leadKinds),
            about: z.string(),
            state: z.string(),
            stops: json(z.array(stop)),
            judged: json(z.array(stop)),
          })
          .parse(row),
      );
    const allowed = new Set<StopMatch["stop"]>();
    const owed = new Set<StopMatch["stop"]>();

    for (const item of items) {
      for (const name of item.state === "allowed" ? item.stops : item.judged) {
        if (item.state === "allowed") {
          owed.delete(name);
          if (item.about === about) {
            allowed.add(name);
          }
        } else if (item.kind === kind) {
          owed.add(name);
        }
      }
    }

    return { allowed: [...allowed], owed: [...owed] };
  }

  /**
   * Whether the owner answered about this job's failure since its last attempt began. That is their word for one more
   * try, even past the attempt limit; the next attempt uses it up.
   */
  grantsAttempt(jobId: string): boolean {
    return Boolean(
      this.db
        .prepare(`
        SELECT 1 FROM lead_items
        WHERE subject_job_id = ? AND kind = 'failure' AND state IN ('allowed', 'replied')
          AND closed_at > COALESCE((SELECT MAX(created_at) FROM job_attempts WHERE job_id = ?), 0)
      `)
        .get(jobId, jobId),
    );
  }

  /**
   * Whether the owner answered about merging this commit although these checks failed, or none ran. One that failed
   * since is a new question.
   */
  answeredUnchecked(subject: LeadSubject, headSha: string, failed: readonly string[]): boolean {
    const answered = this.db
      .prepare(
        "SELECT unchecked FROM lead_items WHERE subject = ? AND state = 'replied' AND unchecked IS NOT NULL AND about = ?",
      )
      .all(subjectKey(subject), `commit:${headSha}`)
      .map((row) => json(z.array(z.string())).parse(row.unchecked));

    return answered.length > 0 && failed.every((name) => answered.some((names) => names.includes(name)));
  }

  private transaction<T>(operation: () => T): T {
    return inTransaction(this.db, operation);
  }

  close(): void {
    this.db.close();
  }
}
