import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { openDatabase } from "./database.ts";

// The list of job changes waiting to be told to the owner. A database trigger (schema 57) adds a row in the same
// transaction as each change into ready, waiting, done or failed. This store only reads that list and records how
// sending went; it never decides what is worth telling.

export type NotifiedStatus = "ready" | "waiting" | "done" | "failed";

/** What the lead agent has to tell the owner. These are written by the code that finds them, not by the trigger. */
export const leadAlerts = ["needs_you_job", "needs_you_plan", "goal_finished", "lead_paused", "lead_limit"] as const;
export type LeadAlert = (typeof leadAlerts)[number];

export type OutboxEntry = {
  eventId: string;
  // The job the change is about. For a lead alert about a plan or goal it is that goal, and "" for one about neither.
  jobId: string;
  jobNumber: number | null;
  status: NotifiedStatus | LeadAlert;
  // A planner has written a plan that nobody has approved yet.
  planReady: boolean;
  occurredAt: string;
  // The line a person typed for Slack, if any.
  slackSummary: string | null;
  // Which try this is, counting from 1.
  attempt: number;
};

const row = z.object({
  event_id: z.string(),
  job_id: z.string(),
  job_number: z.number().int().nullable(),
  status: z.enum(["ready", "waiting", "done", "failed", ...leadAlerts]),
  plan_ready: z.number().int(),
  occurred_at: z.string(),
  slack_summary: z.string().nullable(),
  attempts: z.number().int(),
});

export type OutboxPolicy = {
  /** Tries before a change is given up on. */
  maxAttempts: number;
  /** A change older than this is no longer news, and is skipped. This also covers a long time switched off. */
  maxAgeMs: number;
  /** Wait before the next try, given the try that was just made. */
  backoffMs: (attempt: number) => number;
};

/** Lists an alert of the lead agent, in the caller's transaction. The same `key` is never listed twice. */
export function addLeadAlert(
  db: DatabaseSync,
  alert: { status: LeadAlert; key: string; subjectId?: string; at: string },
): void {
  db.prepare(
    "INSERT OR IGNORE INTO notification_outbox (event_id, job_id, status, occurred_at) VALUES (?, ?, ?, ?)",
  ).run(`${alert.status}.${alert.key}`, alert.subjectId ?? "", alert.status, alert.at);
}

export class NotificationStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  /**
   * The changes that are due, oldest first. Each one is counted as tried and given its next try time before it is
   * returned, so a crash while sending cannot make it be tried for ever.
   */
  claimDue(now: number, policy: OutboxPolicy, limit = 10): OutboxEntry[] {
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const oldest = new Date(now - policy.maxAgeMs).toISOString();
      this.db
        .prepare("UPDATE notification_outbox SET state = 'expired' WHERE state = 'pending' AND occurred_at < ?")
        .run(oldest);
      this.db
        .prepare("UPDATE notification_outbox SET state = 'abandoned' WHERE state = 'pending' AND attempts >= ?")
        .run(policy.maxAttempts);

      // A planner's job passes through ready on its way to done, and only done is news.
      this.db
        .prepare(`
        UPDATE notification_outbox SET state = 'expired'
        WHERE state = 'pending' AND status = 'ready' AND job_id IN (SELECT planner_job_id FROM goals)
      `)
        .run();

      // A lead agent's own runs are never news. Where it is at work it deals with the rest, and asks when it must.
      this.db
        .prepare(`
        UPDATE notification_outbox SET state = 'expired'
        WHERE state = 'pending' AND status IN ('ready', 'waiting', 'done', 'failed') AND job_id IN (
          SELECT j.id FROM jobs j LEFT JOIN repositories r ON r.id = j.repository_id
          WHERE j.lead = 1 OR (r.lead_enabled = 1 AND NOT EXISTS (SELECT 1 FROM lead_settings WHERE paused = 1))
        )
      `)
        .run();

      const due = this.db
        .prepare(`
        SELECT event_id, job_id, (SELECT number FROM jobs WHERE jobs.id = o.job_id) AS job_number, status, occurred_at,
          (SELECT slack_summary FROM jobs WHERE jobs.id = o.job_id) AS slack_summary, attempts,
          status = 'done' AND EXISTS (
            SELECT 1 FROM goals g JOIN goal_plans p ON p.goal_id = g.id
            WHERE g.planner_job_id = o.job_id AND g.state = 'draft' AND g.discussing = 0
          ) AS plan_ready
        FROM notification_outbox o
        WHERE state = 'pending' AND next_attempt_at <= ?
        ORDER BY occurred_at, o.rowid LIMIT ?
      `)
        .all(now, limit)
        .map((value) => row.parse(value));
      const entries: OutboxEntry[] = [];

      for (const item of due) {
        const attempt = item.attempts + 1;
        this.db
          .prepare("UPDATE notification_outbox SET attempts = ?, next_attempt_at = ? WHERE event_id = ?")
          .run(attempt, now + policy.backoffMs(attempt), item.event_id);
        entries.push({
          eventId: item.event_id,
          jobId: item.job_id,
          jobNumber: item.job_number,
          status: item.status,
          planReady: item.plan_ready === 1,
          occurredAt: item.occurred_at,
          slackSummary: item.slack_summary,
          attempt,
        });
      }

      this.db.exec("COMMIT");
      return entries;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  markSent(eventId: string): void {
    this.db.prepare("UPDATE notification_outbox SET state = 'sent' WHERE event_id = ?").run(eventId);
  }

  /** The destination refused it for good, or the tries ran out. */
  markAbandoned(eventId: string): void {
    this.db.prepare("UPDATE notification_outbox SET state = 'abandoned' WHERE event_id = ?").run(eventId);
  }

  /** The destination asked to be left alone for a while. */
  retryNotBefore(eventId: string, at: number): void {
    this.db
      .prepare("UPDATE notification_outbox SET next_attempt_at = MAX(next_attempt_at, ?) WHERE event_id = ?")
      .run(at, eventId);
  }

  /** Forget changes that are over, and any that have been waiting for a week. */
  prune(now: number, keepMs = 7 * 24 * 60 * 60 * 1_000): number {
    const cutoff = new Date(now - keepMs).toISOString();

    return Number(this.db.prepare("DELETE FROM notification_outbox WHERE occurred_at < ?").run(cutoff).changes);
  }

  /** How many changes are in each state. For tests and diagnosis. */
  counts(): Record<string, number> {
    const counts: Record<string, number> = {};

    for (const value of this.db.prepare("SELECT state, count(*) AS n FROM notification_outbox GROUP BY state").all()) {
      const { state, n } = z.object({ state: z.string(), n: z.number() }).parse(value);
      counts[state] = n;
    }

    return counts;
  }

  close(): void {
    this.db.close();
  }
}
