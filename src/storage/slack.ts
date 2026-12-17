import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { screenCount } from "../goals/design-pack.ts";
import { stopNames } from "../lead/decision.ts";
import { openDatabase } from "./database.ts";

// What the Slack chat remembers: who the owner is, which message is about what, and which events it has handled.

export type SlackKind = "item" | "question" | "brief" | "notice";
const slackKind = z.enum(["item", "question", "brief", "notice"]);
const noticeStatus = z.enum(["goal_finished", "lead_paused", "lead_limit"]);

/** Something the owner is told and has nothing to do about. */
export type SlackNotice = {
  ref: string;
  status: z.infer<typeof noticeStatus>;
  goalId: string | null;
  title: string | null;
};
// Older than this it is no longer news, such as when the chat is first set up.
const newsMs = 2 * 60 * 60_000;

/** Something that waits for the owner, with what its message shows. */
export type SlackPending = {
  kind: SlackKind;
  ref: string;
  jobId: string | null;
  goalId: string | null;
  number: number | null;
  title: string;
  question: string;
  recommendation: string | null;
  reason: string;
  stops: (typeof stopNames)[number][];
  matches: { path: string; line: string }[];
  // The agent asks for secret values, which are only ever given in the dashboard.
  secrets: boolean;
  // For a brief: the design version its plan carries, if any, and how many screens that version has.
  designVersion: number | null;
  screens: number;
  // For a brief: whether its goal is a design, for a new product or a repository the factory has.
  design: "new" | "existing" | null;
};

export type SlackPosted = { kind: SlackKind; ref: string; channel: string; ts: string };

const json = <T extends z.ZodType>(schema: T) =>
  z
    .string()
    .transform((text) => JSON.parse(text) as unknown)
    .pipe(schema);
const pendingRow = z.object({
  kind: slackKind,
  ref: z.string(),
  job_id: z.string().nullable(),
  goal_id: z.string().nullable(),
  number: z.number().nullable(),
  title: z.string(),
  question: z.string(),
  recommendation: z.string().nullable(),
  reason: z.string(),
  stops: json(z.array(z.enum(stopNames))),
  matches: json(z.array(z.object({ path: z.string(), line: z.string() }))),
  secrets: z.number(),
  design_version: z.number().int().nullable(),
  design_paths: json(z.array(z.string())),
  design: z.enum(["new", "existing"]).nullable().default(null),
});
// The paths of a plan's design version, from which its screens are counted.
const designPaths = `(SELECT json_group_array(df.path) FROM design_files df
  WHERE df.goal_id = gp.goal_id AND df.version = gp.design_version)`;
// An agent can be answered while it waits, or after it gave its place back. One whose worker died cannot.
const answerable = `(j.state = 'waiting' OR (j.state = 'interrupted' AND json_extract((
  SELECT data FROM job_events WHERE job_id = j.id ORDER BY sequence DESC LIMIT 1
), '$.step') = 'park_question'))`;
function toPending(value: unknown): SlackPending {
  const row = pendingRow.parse(value);

  return {
    kind: row.kind,
    ref: row.ref,
    jobId: row.job_id,
    goalId: row.goal_id,
    number: row.number,
    title: row.title,
    question: row.question,
    recommendation: row.recommendation,
    reason: row.reason,
    stops: row.stops,
    matches: row.matches,
    secrets: row.secrets === 1,
    designVersion: row.design_version,
    screens: screenCount(row.design_paths.map((path) => ({ path }))),
    design: row.design,
  };
}

const keepSeenMs = 7 * 24 * 60 * 60_000;

export class SlackStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(path: string, options: { now?: () => number } = {}) {
    this.db = openDatabase(path);
    this.now = options.now ?? Date.now;
  }

  owner(): string | null {
    const row = this.db.prepare("SELECT owner FROM slack_settings WHERE id = 1").get();

    return z.object({ owner: z.string().nullable() }).parse(row).owner;
  }

  setOwner(owner: string | null): void {
    // What was sent to someone else has not been sent to this one.
    if (owner !== null && owner !== this.owner()) {
      this.db.prepare("DELETE FROM slack_messages WHERE open = 1").run();
    }

    this.db.prepare("UPDATE slack_settings SET owner = ? WHERE id = 1").run(owner);
  }

  problem(): string | null {
    const row = this.db.prepare("SELECT problem FROM slack_settings WHERE id = 1").get();

    return z.object({ problem: z.string().nullable() }).parse(row).problem;
  }

  setProblem(problem: string | null): void {
    this.db.prepare("UPDATE slack_settings SET problem = ? WHERE id = 1").run(problem);
  }

  /** True the first time it is asked about this key. */
  first(key: string): boolean {
    this.db.prepare("DELETE FROM slack_seen WHERE at < ?").run(this.now() - keepSeenMs);

    return (
      Number(this.db.prepare("INSERT OR IGNORE INTO slack_seen (key, at) VALUES (?, ?)").run(key, this.now()).changes) >
      0
    );
  }

  /** What waits for the owner and has no message yet, oldest first. */
  unposted(): SlackPending[] {
    return this.db
      .prepare(`
      SELECT * FROM (
        SELECT 'item' AS kind, i.id AS ref, COALESCE(p.id, i.subject_job_id) AS job_id,
          COALESCE(i.subject_goal_id, g.id) AS goal_id, COALESCE(p.number, j.number) AS number,
          COALESCE(j.title, sg.title) AS title, i.question, i.recommendation, i.reason, i.stops, i.matches,
          i.kind = 'question' AND EXISTS (
            SELECT 1 FROM job_questions q WHERE q.job_id = j.id AND q.answer IS NULL AND q.secrets IS NOT NULL
          ) AS secrets,
          NULL AS design_version, '[]' AS design_paths, i.created_at AS at, NULL AS design
        FROM lead_items i
        LEFT JOIN jobs j ON j.id = i.subject_job_id
        LEFT JOIN jobs p ON p.id = j.id
        LEFT JOIN goals g ON g.planner_job_id = j.id
        LEFT JOIN goals sg ON sg.id = i.subject_goal_id
        WHERE i.state = 'open'
          -- A brief has a message of its own, whether or not there is a lead.
          AND NOT (i.kind = 'plan' AND COALESCE(sg.product, 0) = 1)
        UNION ALL
        -- One message per finished run of the planner: a question it answers without rewriting brings the brief back.
        SELECT 'brief', gp.id || ':' || p.version, NULL, g.id, NULL, g.title, gp.plan, (
          SELECT text FROM goal_messages m WHERE m.goal_id = g.id AND m.author = 'planner'
            AND m.id > (SELECT MAX(id) FROM goal_messages WHERE goal_id = g.id AND author = 'you')
          ORDER BY m.id DESC LIMIT 1
        ), '', '[]', '[]', 0, gp.design_version, ${designPaths}, gp.created_at, g.design
        FROM goal_plans gp JOIN goals g ON g.id = gp.goal_id JOIN jobs p ON p.id = g.planner_job_id
        WHERE g.product = 1 AND g.state = 'draft' AND g.archived = 0 AND p.state IN ('ready', 'done')
          AND gp.id = (SELECT MAX(id) FROM goal_plans WHERE goal_id = g.id)
        UNION ALL
        SELECT 'question', CAST(q.id AS TEXT), j.id, NULL, j.number, j.title, q.question, NULL, '', '[]', '[]',
          q.secrets IS NOT NULL, NULL, '[]', q.asked_at, NULL
        FROM job_questions q JOIN jobs j ON j.id = q.job_id LEFT JOIN repositories r ON r.id = j.repository_id
        WHERE q.answer IS NULL AND q.id = (SELECT MAX(id) FROM job_questions WHERE job_id = j.id)
          AND j.lead = 0 AND j.archived = 0 AND ${answerable}
          AND (COALESCE(r.lead_enabled, 0) = 0 OR EXISTS (SELECT 1 FROM lead_settings WHERE paused = 1))
          AND NOT EXISTS (SELECT 1 FROM lead_items i WHERE i.state = 'open' AND i.subject_job_id = j.id)
      ) w
      WHERE NOT EXISTS (SELECT 1 FROM slack_messages m WHERE m.kind = w.kind AND m.ref = w.ref)
      ORDER BY at LIMIT 10
    `)
      .all()
      .map(toPending);
  }

  /** What a message about this showed, whether or not it still waits. Null once it is gone. */
  shown(kind: SlackKind, ref: string): SlackPending | null {
    const query = {
      item: `
        SELECT 'item' AS kind, i.id AS ref, i.subject_job_id AS job_id, COALESCE(i.subject_goal_id, g.id) AS goal_id,
          j.number, COALESCE(j.title, sg.title) AS title, i.question, i.recommendation, i.reason, i.stops, i.matches,
          0 AS secrets, NULL AS design_version, '[]' AS design_paths
        FROM lead_items i
        LEFT JOIN jobs j ON j.id = i.subject_job_id
        LEFT JOIN goals g ON g.planner_job_id = j.id
        LEFT JOIN goals sg ON sg.id = i.subject_goal_id
        WHERE i.id = ?`,
      question: `
        SELECT 'question' AS kind, CAST(q.id AS TEXT) AS ref, j.id AS job_id, NULL AS goal_id, j.number, j.title,
          q.question, NULL AS recommendation, '' AS reason, '[]' AS stops, '[]' AS matches,
          q.secrets IS NOT NULL AS secrets, NULL AS design_version, '[]' AS design_paths
        FROM job_questions q JOIN jobs j ON j.id = q.job_id
        WHERE q.id = CAST(? AS INTEGER)`,
      brief: `
        SELECT 'brief' AS kind, CAST(gp.id AS TEXT) AS ref, NULL AS job_id, g.id AS goal_id, NULL AS number, g.title,
          gp.plan AS question, NULL AS recommendation, '' AS reason, '[]' AS stops, '[]' AS matches, 0 AS secrets,
          gp.design_version, ${designPaths} AS design_paths, g.design
        FROM goal_plans gp JOIN goals g ON g.id = gp.goal_id
        WHERE gp.id = CAST(? AS INTEGER)`,
      notice: null,
    }[kind];
    const row = query ? this.db.prepare(query).get(ref) : undefined;

    return row ? toPending(row) : null;
  }

  /** What the owner should be told and has not been, oldest first. */
  notices(): SlackNotice[] {
    return this.db
      .prepare(`
      SELECT o.event_id, o.status, g.id AS goal_id, g.title
      FROM notification_outbox o LEFT JOIN goals g ON g.id = o.job_id
      WHERE o.status IN ('goal_finished', 'lead_paused', 'lead_limit') AND o.occurred_at >= ?
        AND NOT EXISTS (SELECT 1 FROM slack_messages m WHERE m.kind = 'notice' AND m.ref = o.event_id)
      ORDER BY o.occurred_at, o.rowid LIMIT 10
    `)
      .all(new Date(this.now() - newsMs).toISOString())
      .map((value) => {
        const row = z
          .object({
            event_id: z.string(),
            status: noticeStatus,
            goal_id: z.string().nullable(),
            title: z.string().nullable(),
          })
          .parse(value);

        return { ref: row.event_id, status: row.status, goalId: row.goal_id, title: row.title };
      });
  }

  /** A notice was sent. Nothing about it can change later, so its message is never looked at again. */
  told(ref: string, at: { channel: string; ts: string }): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO slack_messages (channel, ts, kind, ref, open, posted_at) VALUES (?, ?, 'notice', ?, 0, ?)",
      )
      .run(at.channel, at.ts, ref, this.now());
  }

  posted(message: SlackPosted): void {
    this.db
      .prepare("INSERT OR IGNORE INTO slack_messages (channel, ts, kind, ref, posted_at) VALUES (?, ?, ?, ?, ?)")
      .run(message.channel, message.ts, message.kind, message.ref, this.now());
  }

  /** What the message at this place in Slack is about. */
  at(channel: string, ts: string): SlackPosted | null {
    const row = this.db
      .prepare("SELECT kind, ref, channel, ts FROM slack_messages WHERE channel = ? AND ts = ?")
      .get(channel, ts);

    return row ? z.object({ kind: slackKind, ref: z.string(), channel: z.string(), ts: z.string() }).parse(row) : null;
  }

  /** The job whose agent still waits for an answer to this very question, or null. */
  questionJob(ref: string): { jobId: string; secrets: boolean } | null {
    const row = this.db
      .prepare(`
      SELECT q.job_id, q.secrets IS NOT NULL AS secrets FROM job_questions q
      WHERE q.id = ? AND q.answer IS NULL AND q.id = (SELECT MAX(id) FROM job_questions WHERE job_id = q.job_id)
    `)
      .get(Number(ref));

    if (!row) {
      return null;
    }

    const found = z.object({ job_id: z.string(), secrets: z.number() }).parse(row);

    return { jobId: found.job_id, secrets: found.secrets === 1 };
  }

  /** Whether the question this item of the lead's is about is still the one its agent waits on. */
  stillAsks(itemId: string): boolean {
    return Boolean(
      this.db
        .prepare(`
        SELECT 1 FROM lead_items i JOIN job_questions q
          ON q.id = (SELECT MAX(id) FROM job_questions WHERE job_id = i.subject_job_id)
        WHERE i.id = ? AND (i.subject_goal_id IS NOT NULL OR (q.answer IS NULL AND i.about = 'question:' || q.id))
      `)
        .get(itemId),
    );
  }

  /**
   * The draft goal whose latest plan this message showed, or null. `ready` also needs its planner to have finished,
   * which an approval does and a reply does not.
   */
  briefGoal(ref: string, ready: boolean): string | null {
    const row = this.db
      .prepare(`
      SELECT g.id FROM goal_plans gp JOIN goals g ON g.id = gp.goal_id JOIN jobs p ON p.id = g.planner_job_id
      WHERE gp.id = ? AND g.product = 1 AND g.state = 'draft' AND g.archived = 0
        ${ready ? "AND p.state IN ('ready', 'done')" : ""}
        AND gp.id = (SELECT MAX(id) FROM goal_plans WHERE goal_id = g.id)
    `)
      .get(Number.parseInt(ref, 10));

    return row ? z.object({ id: z.string() }).parse(row).id : null;
  }

  /** Messages that still look open although what they are about has been dealt with. */
  settled(): (SlackPosted & { outcome: string })[] {
    return this.db
      .prepare(`
      SELECT m.kind, m.ref, m.channel, m.ts,
        CASE COALESCE(i.state, '') WHEN 'allowed' THEN 'You allowed this.' WHEN 'replied' THEN 'You replied.'
          ELSE CASE
            WHEN q.answer IS NOT NULL THEN 'This was answered.'
            WHEN g.state = 'approved' THEN 'You approved this.'
            WHEN g.state = 'draft' THEN 'The planner is writing this again.'
            ELSE 'This no longer waits for you.'
          END
        END AS outcome
      FROM slack_messages m
      LEFT JOIN lead_items i ON m.kind = 'item' AND i.id = m.ref
      LEFT JOIN job_questions q ON m.kind = 'question' AND q.id = CAST(m.ref AS INTEGER)
      LEFT JOIN jobs j ON j.id = q.job_id
      LEFT JOIN goal_plans gp ON m.kind = 'brief' AND gp.id = CAST(m.ref AS INTEGER)
      LEFT JOIN goals g ON g.id = gp.goal_id
      LEFT JOIN jobs p ON p.id = g.planner_job_id
      WHERE m.open = 1 AND CASE m.kind
        WHEN 'brief' THEN g.id IS NULL OR g.state <> 'draft' OR g.archived = 1 OR p.state NOT IN ('ready', 'done')
          OR gp.id <> (SELECT MAX(id) FROM goal_plans WHERE goal_id = g.id)
          OR p.version <> CAST(substr(m.ref, instr(m.ref, ':') + 1) AS INTEGER)
        WHEN 'item' THEN COALESCE(i.state, 'gone') <> 'open'
        ELSE q.id IS NULL OR q.answer IS NOT NULL OR NOT ${answerable}
          OR q.id <> (SELECT MAX(id) FROM job_questions WHERE job_id = q.job_id)
      END
      LIMIT 10
    `)
      .all()
      .map((row) =>
        z
          .object({
            kind: slackKind,
            ref: z.string(),
            channel: z.string(),
            ts: z.string(),
            outcome: z.string(),
          })
          .parse(row),
      );
  }

  closed(channel: string, ts: string): void {
    this.db.prepare("UPDATE slack_messages SET open = 0 WHERE channel = ? AND ts = ?").run(channel, ts);
  }

  /** Messages about a job that is done since, and that still show all they asked. */
  finished(): SlackPosted[] {
    return this.db
      .prepare(`
      SELECT m.kind, m.ref, m.channel, m.ts
      FROM slack_messages m
      LEFT JOIN lead_items i ON m.kind = 'item' AND i.id = m.ref
      LEFT JOIN job_questions q ON m.kind = 'question' AND q.id = CAST(m.ref AS INTEGER)
      JOIN jobs j ON j.id = COALESCE(i.subject_job_id, q.job_id) AND j.state = 'done'
      WHERE m.open IN (0, 1) AND m.channel <> 'unsent' AND COALESCE(i.state, '') <> 'open'
        -- A planner is done once its plan is written, which is when the goal starts.
        AND NOT EXISTS (SELECT 1 FROM goals g WHERE g.planner_job_id = j.id)
      ORDER BY m.posted_at LIMIT 10
    `)
      .all()
      .map((row) => z.object({ kind: slackKind, ref: z.string(), channel: z.string(), ts: z.string() }).parse(row));
  }

  /** The message is down to one line, which is the last that happens to it. */
  shortened(channel: string, ts: string): void {
    this.db.prepare("UPDATE slack_messages SET open = 2 WHERE channel = ? AND ts = ?").run(channel, ts);
  }

  close(): void {
    this.db.close();
  }
}
