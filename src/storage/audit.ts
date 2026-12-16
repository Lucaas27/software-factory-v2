import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { type AuditType, auditTypes } from "../audit-types.ts";
import { openDatabase } from "./database.ts";

// One timeline of who did what. Job state changes and deliveries are read from the tables that already record them;
// everything else a person does in the dashboard is written to audit_log.

export type AuditActor = "you" | "lead" | "worker" | "factory";

export type AuditEntry = {
  id: string;
  at: number;
  actor: AuditActor;
  action: string;
  summary: string;
  jobId: string | null;
  repositoryId: string | null;
};

export type AuditRecord = {
  // Who did it; a person unless said otherwise.
  actor?: AuditActor;
  action: string;
  summary: string;
  jobId?: string | null;
  repositoryId?: string | null;
};

const maxAuditRows = 5_000;
const summary = z.string().trim().min(1).max(500);

const stateLabels: Record<string, string> = {
  queued: "queued",
  claimed: "claimed",
  working: "working",
  waiting: "waiting for an answer",
  verifying: "checking",
  ready: "ready for review",
  done: "done",
  failed: "failed",
  stopped: "stopped",
  interrupted: "interrupted",
};

// What the factory did by itself in a repository with a lead agent.
const stepChanges: Record<string, { action: string; verb: string }> = {
  fix_conflict: { action: "job.conflict_fix", verb: "Queued to fix its conflicts" },
  redeliver: { action: "job.redelivered", verb: "Queued to deliver its work again" },
  finish: { action: "job.merged_done", verb: "Done, its pull request was merged" },
  park_question: { action: "job.question_parked", verb: "Gave its place back while its question waits for you" },
  other: { action: "job.changed", verb: "Changed by the factory" },
};

/** Who made a state change, from the change itself: only people approve, retry, send back or stop queued work. */
function describeChange(
  from: string,
  to: string,
  automatic = false,
): { actor: AuditActor; action: string; verb: string } {
  if (from === "ready" && to === "done" && automatic) {
    return { actor: "worker", action: "job.merged_done", verb: "Done, its pull request was merged" };
  }
  if (from === "ready" && to === "done") {
    return { actor: "you", action: "job.approved", verb: "Approved" };
  }
  if (from === "ready" && to === "queued") {
    return { actor: "you", action: "job.sent_back", verb: "Sent back for rework" };
  }
  if (from === "interrupted" && to === "queued" && automatic) {
    return { actor: "factory", action: "job.requeued", verb: "Queued again" };
  }
  if ((from === "failed" || from === "stopped" || from === "interrupted") && to === "queued") {
    return { actor: "you", action: "job.retried", verb: "Retried" };
  }
  if (to === "stopped") {
    return { actor: "you", action: "job.stopped", verb: "Stopped" };
  }
  if (to === "interrupted") {
    return { actor: "factory", action: "job.interrupted", verb: "Interrupted (the worker stopped answering)" };
  }
  if (to === "claimed") {
    return { actor: "worker", action: "job.claimed", verb: "Picked up by a worker" };
  }
  return { actor: "worker", action: `job.${to}`, verb: `Now ${stateLabels[to] ?? to}` };
}

const leadVerbs: Record<string, string> = {
  merge: "Approved for merging",
  merge_gave_up: "Approved for merging, which did not work",
  accept: "Accepted",
  send_back: "Sent back for rework",
  approve: "Approved the plan",
  change: "Asked the planner for changes",
  answer: "Answered the agent",
  retry: "Queued again",
  split: "Split into smaller jobs",
  ask_owner: "Asked you",
};

const deliveryVerbs: Record<string, string> = {
  merged: "Merged the pull request",
  pull_request_open: "Opened a pull request",
  not_merged: "Opened a pull request, not merged",
  no_changes: "Delivered nothing: no changes",
  failed: "Delivery failed",
};

export class AuditStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  record(entry: AuditRecord, now = Date.now()): void {
    this.db
      .prepare(`
      INSERT INTO audit_log (at, actor, action, summary, job_id, repository_id) VALUES (?, ?, ?, ?, ?, ?)
    `)
      .run(
        now,
        entry.actor ?? "you",
        z
          .string()
          .regex(/^[a-z_]+\.[a-z_]+$/)
          .parse(entry.action),
        summary.parse(entry.summary.slice(0, 500)),
        entry.jobId ?? null,
        entry.repositoryId ?? null,
      );
    this.db.prepare(`DELETE FROM audit_log WHERE id <= (SELECT MAX(id) FROM audit_log) - ${maxAuditRows}`).run();
  }

  /** Newest first. `before` pages back in time; `repositoryId` keeps one repository's work and its settings. */
  timeline(input: { limit?: number; before?: number; repositoryId?: string } = {}): AuditEntry[] {
    const limit = z
      .number()
      .int()
      .min(1)
      .max(200)
      .parse(input.limit ?? 100);

    return this.newest(limit, input).slice(0, limit);
  }

  /**
   * One page of the filtered history, and how many entries match. Unlike `timeline`, a repository filter keeps only
   * that repository's entries. Entries are counted before they are cut into pages, so none falls between two.
   */
  page(input: { limit?: number; offset?: number; repositoryId?: string; type?: AuditType; actor?: AuditActor } = {}): {
    entries: AuditEntry[];
    total: number;
  } {
    const limit = z
      .number()
      .int()
      .min(1)
      .max(200)
      .parse(input.limit ?? 25);
    const offset = z
      .number()
      .int()
      .min(0)
      .parse(input.offset ?? 0);
    const prefixes: readonly string[] | null = input.type ? auditTypes[input.type].prefixes : null;
    const matching = this.newest(maxAuditRows, { repositoryId: input.repositoryId }).filter(
      (entry) =>
        (input.repositoryId === undefined || entry.repositoryId === input.repositoryId) &&
        (input.actor === undefined || entry.actor === input.actor) &&
        (!prefixes || prefixes.includes(entry.action.split(".")[0])),
    );

    return { entries: matching.slice(offset, offset + limit), total: matching.length };
  }

  /** Up to `limit` entries from each source, merged, newest first. */
  private newest(limit: number, input: { before?: number; repositoryId?: string }): AuditEntry[] {
    const before = z
      .number()
      .int()
      .min(0)
      .parse(input.before ?? Number.MAX_SAFE_INTEGER);
    const repositoryId = input.repositoryId === undefined ? null : z.string().uuid().parse(input.repositoryId);
    const scope = repositoryId === null ? "" : "AND j.repository_id = ?";
    const args = repositoryId === null ? [] : [repositoryId];

    const events = this.db
      .prepare(`
      SELECT e.job_id, e.sequence, e.type, e.data, e.created_at, j.title, j.repository_id,
        (SELECT 1 FROM goals g WHERE g.planner_job_id = e.job_id) AS planner
      FROM job_events e
      JOIN jobs j ON j.id = e.job_id
      WHERE e.created_at < ? AND j.lead = 0 AND json_extract(e.data, '$.by') IS NULL ${scope}
      ORDER BY e.created_at DESC LIMIT ?
    `)
      .all(before >= 253402300800000 ? "9999-12-31T23:59:59.999Z" : new Date(before).toISOString(), ...args, limit)
      .map((value) => {
        const row = z
          .object({
            job_id: z.string(),
            sequence: z.number().int(),
            type: z.string(),
            data: z.string(),
            created_at: z.string(),
            title: z.string(),
            repository_id: z.string(),
            planner: z.number().nullable(),
          })
          .parse(value);
        const at = Date.parse(row.created_at);
        const change = z
          .object({
            from: z.string(),
            to: z.string(),
            automatic: z.boolean().optional(),
            step: z.string().optional(),
          })
          .nullable()
          .catch(null)
          .parse(JSON.parse(row.data));
        const described =
          row.type === "created" || !change
            ? { actor: "you" as const, action: "job.created", verb: "Created" }
            : row.planner && change.to === "done"
              ? { actor: "worker" as const, action: "goal.planned", verb: "Wrote the plan" }
              : row.planner && change.from === "done" && change.to === "queued"
                ? { actor: "you" as const, action: "goal.replan", verb: "Asked the planner again" }
                : row.planner && change.to === "ready"
                  ? {
                      actor: "worker" as const,
                      action: "goal.plan_ready",
                      verb: "Plan written, waiting for your approval",
                    }
                  : change.step
                    ? { actor: "factory" as const, ...(stepChanges[change.step] ?? stepChanges.other) }
                    : describeChange(change.from, change.to, change.automatic);

        return {
          id: `event:${row.job_id}:${row.sequence}`,
          at,
          actor: described.actor,
          action: described.action,
          summary: `${described.verb}: ${row.title}`,
          jobId: row.job_id,
          repositoryId: row.repository_id,
        };
      });

    const deliveries = this.db
      .prepare(`
      SELECT d.job_id, d.generation, d.status, d.pull_request_number, d.created_at, j.title, j.repository_id
      FROM job_deliveries d JOIN jobs j ON j.id = d.job_id
      WHERE d.created_at < ? ${scope}
      ORDER BY d.created_at DESC LIMIT ?
    `)
      .all(before, ...args, limit)
      .map((value) => {
        const row = z
          .object({
            job_id: z.string(),
            generation: z.number().int(),
            status: z.string(),
            pull_request_number: z.number().int().nullable(),
            created_at: z.number().int(),
            title: z.string(),
            repository_id: z.string(),
          })
          .parse(value);
        const number = row.pull_request_number ? ` #${row.pull_request_number}` : "";

        return {
          id: `delivery:${row.job_id}:${row.generation}`,
          at: row.created_at,
          actor: "worker" as const,
          action: `delivery.${row.status}`,
          summary: `${(deliveryVerbs[row.status] ?? row.status).replace("pull request", `pull request${number}`)}: ${row.title}`,
          jobId: row.job_id,
          repositoryId: row.repository_id,
        };
      });

    const decided = this.db
      .prepare(`
      SELECT l.id, l.action, l.decided_at, json_extract(l.decision, '$.reason') AS reason, l.subject_job_id,
        COALESCE(s.title, g.title) AS title, COALESCE(s.repository_id, g.repository_id) AS repository_id
      FROM lead_runs l LEFT JOIN jobs s ON s.id = l.subject_job_id LEFT JOIN goals g ON g.id = l.subject_goal_id
      JOIN jobs j ON j.id = l.job_id
      WHERE l.state = 'applied' AND l.decided_at < ? ${scope}
      ORDER BY l.decided_at DESC LIMIT ?
    `)
      .all(before, ...args, limit)
      .map((value) => {
        const row = z
          .object({
            id: z.string(),
            action: z.string(),
            decided_at: z.number().int(),
            reason: z.string().nullable(),
            subject_job_id: z.string().nullable(),
            title: z.string(),
            repository_id: z.string(),
          })
          .parse(value);

        return {
          id: `lead:${row.id}`,
          at: row.decided_at,
          actor: "lead" as const,
          action: `lead.${row.action}`,
          summary: `${leadVerbs[row.action] ?? row.action}: ${row.title}${row.reason ? ` (${row.reason})` : ""}`,
          jobId: row.subject_job_id,
          repositoryId: row.repository_id,
        };
      });

    const logged = this.db
      .prepare(`
      SELECT id, at, actor, action, summary, job_id, repository_id FROM audit_log
      WHERE at < ? ${repositoryId === null ? "" : "AND (repository_id = ? OR repository_id IS NULL)"}
      ORDER BY at DESC, id DESC LIMIT ?
    `)
      .all(before, ...args, limit)
      .map((value) => {
        const row = z
          .object({
            id: z.number().int(),
            at: z.number().int(),
            actor: z.enum(["you", "worker", "factory"]),
            action: z.string(),
            summary: z.string(),
            job_id: z.string().nullable(),
            repository_id: z.string().nullable(),
          })
          .parse(value);

        return {
          id: `log:${row.id}`,
          at: row.at,
          actor: row.actor,
          action: row.action,
          summary: row.summary,
          jobId: row.job_id,
          repositoryId: row.repository_id,
        };
      });

    return [...events, ...deliveries, ...decided, ...logged].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  }

  close(): void {
    this.db.close();
  }
}
