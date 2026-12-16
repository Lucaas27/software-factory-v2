import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { effectiveDeliveryMode } from "../delivery/policy.ts";
import { agentChoice } from "../jobs/model.ts";
import {
  type LeadAction,
  type LeadKind,
  type LeadMaterial,
  leadDecision,
  leadKinds,
  leadMaterial,
  stopNames,
} from "../lead/decision.ts";
import type { StopMatch } from "../lead/stops.ts";
import { inTransaction, openDatabase } from "./database.ts";
import { type LeadWork, leadWork, ownerActedAt } from "./lead-needs.ts";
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
  material: LeadMaterial;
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
  material: LeadMaterial;
  state: "queued" | "reported" | "applied" | "dropped" | "failed";
  decision: unknown;
  createdAt: number;
};

export type LeadQuestion = {
  subject: LeadSubject;
  kind: LeadKind;
  stops?: StopMatch["stop"][];
  matches?: StopMatch[];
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
  material: json(leadMaterial),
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

  /** With an open connection instead of a path, its changes are part of the caller's transaction. */
  constructor(source: string | DatabaseSync, options: { now?: () => number } = {}) {
    this.db = typeof source === "string" ? openDatabase(source) : source;
    this.now = options.now ?? Date.now;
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
    const material = leadMaterial.parse(input.material);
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
          JSON.stringify(material),
          this.now(),
        );

      return id;
    });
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
        .run(JSON.stringify(leadDecision(run.kind).parse(decision)), id);
    }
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
        INSERT INTO lead_items (id, subject, subject_job_id, subject_goal_id, kind, stops, matches, question,
          recommendation, reason, version, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(
          id,
          key,
          "jobId" in input.subject ? input.subject.jobId : null,
          "goalId" in input.subject ? input.subject.goalId : null,
          input.kind,
          JSON.stringify(input.stops ?? []),
          JSON.stringify(input.matches ?? []),
          input.question.slice(0, 4_000),
          input.recommendation?.slice(0, 1_000) ?? null,
          input.reason.slice(0, 1_000),
          this.versioned(input.subject)?.version ?? 0,
          this.now(),
        );

      return id;
    });
  }

  /** What waits for the owner, oldest first. */
  items(): LeadItem[] {
    return this.db
      .prepare("SELECT * FROM lead_items WHERE state = 'open' ORDER BY created_at, rowid")
      .all()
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

  /** The owner's words, given to the lead as guidance. They are never read as permission. */
  reply(id: string, text: string): LeadItem {
    return this.settleItem(id, "replied", z.string().trim().min(1).max(4_000).parse(text));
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
      this.db
        .prepare(`
        UPDATE goals SET handed_over_after = COALESCE((SELECT MAX(id) FROM goal_messages WHERE goal_id = goals.id), 0)
        WHERE id = ?
      `)
        .run(goalId);
      this.closeItemsFor({ goalId });
      this.resetCounts({ goalId });
    });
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

  private transaction<T>(operation: () => T): T {
    return inTransaction(this.db, operation);
  }

  close(): void {
    this.db.close();
  }
}
