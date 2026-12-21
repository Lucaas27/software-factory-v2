import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { screenCount } from "../goals/design-pack.ts";
import { stopNames } from "../lead/decision.ts";
import { openDatabase } from "./database.ts";

// What the Slack chat remembers: who the owner is, which message is about what, and which events it has handled.

export type SlackKind = "item" | "question" | "brief" | "notice" | "look" | "design_failed" | "production" | "store";
const slackKind = z.enum(["item", "question", "brief", "notice", "look", "design_failed", "production", "store"]);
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
  // For a brief that was shown: its goal is still a draft, so its design versions are still kept.
  draft: boolean;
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
  draft: z.number().default(0),
});
// The paths of a plan's design version, from which its screens are counted.
const designPaths = `(SELECT json_group_array(df.path) FROM design_files df
  WHERE df.goal_id = gp.goal_id AND df.version = gp.design_version)`;
// A goal whose jobs are all done, as GoalStore counts it: jobs split into parts count by their parts.
const finishedGoal = (goal: string) => `(${goal}.state = 'approved'
  AND EXISTS (SELECT 1 FROM jobs fj WHERE fj.goal_id = ${goal}.id)
  AND NOT EXISTS (SELECT 1 FROM jobs fj WHERE fj.goal_id = ${goal}.id AND fj.state <> 'done'
    AND NOT EXISTS (SELECT 1 FROM jobs part WHERE part.split_from = fj.id)))`;
// A look message is about one round: each finished fix of the goal asks again, under a ref of its own.
const finishedFixes = `(SELECT count(*) FROM goals fx WHERE fx.fixes_goal_id = g.id AND ${finishedGoal("fx")})`;
// For a look: the product's name, where staging shows it, and the newest pull requests of the goal and its fixes,
// for the owner to open.
const lookShows = `json_object('product', COALESCE(pg.title, g.title),
  'web', (SELECT staging_web_url FROM repositories WHERE id = g.repository_id),
  'phone', (SELECT staging_phone_url FROM repositories WHERE id = g.repository_id),
  'links', json((
  SELECT json_group_array(url) FROM (
    SELECT d.pull_request_url AS url FROM job_deliveries d JOIN jobs lj ON lj.id = d.job_id
    WHERE (lj.goal_id = g.id OR lj.goal_id IN (SELECT id FROM goals WHERE fixes_goal_id = g.id))
      AND d.status IN ('merged', 'pull_request_open') AND d.pull_request_url IS NOT NULL
      AND d.generation = (SELECT MAX(generation) FROM job_deliveries WHERE job_id = d.job_id)
    ORDER BY d.created_at DESC, d.rowid DESC LIMIT 10))))`;
// An agent can be answered while it waits, or after it gave its place back. One whose worker died cannot.
const answerable = `(j.state = 'waiting' OR (j.state = 'interrupted' AND json_extract((
  SELECT data FROM job_events WHERE job_id = j.id ORDER BY sequence DESC LIMIT 1
), '$.step') = 'park_question'))`;
// A design's planner that ended without a design and will not try again by itself. One parked on a question for
// the owner has not failed: the question is the message.
const designGaveUp = `(p.state IN ('failed', 'stopped') OR (p.state = 'interrupted' AND COALESCE(json_extract((
  SELECT data FROM job_events WHERE job_id = p.id ORDER BY sequence DESC LIMIT 1
), '$.step'), '') <> 'park_question'))`;
// A production message is about one release in one phase: `<release id>:<phase>`. `setup` offers Set up production,
// `release` offers Release; later phases (results, a restore offer) add a phase here and need no schema change.
const productionRelease = (ref: string) => `substr(${ref}, 1, instr(${ref} || ':', ':') - 1)`;
// What a proposal shows, for the message to be built from.
const proposalShows = `json_object('repository', r.owner || '/' || r.name, 'version', pr.version, 'notes', pr.notes,
  'databaseChange', pr.database_change, 'sha', pr.sha, 'lastOkSha', r.last_ok_sha, 'bookmarkAt', pr.bookmark_at)`;
// A store message is about one submission: `<submission id>`, with a suffix after a colon for later kinds of message.
const storeSubmission = (ref: string) => `substr(${ref}, 1, instr(${ref} || ':', ':') - 1)`;
// What an offer shows, for the message to be built from. `first`: nothing was ever sent to Apple for this app yet (a row that failed before it left does not count).
const storeShows = `json_object('repository', r.owner || '/' || r.name, 'version', rel.version, 'sha', s.sha,
  'listing', json(s.listing), 'first', NOT EXISTS (SELECT 1 FROM app_store_submissions o
    WHERE o.repository_id = s.repository_id AND o.id <> s.id
      AND o.state IN ('submitting', 'waiting_for_build', 'in_review', 'approved', 'rejected', 'cancelled')))`;
// A failed design's message is about one failure: `<planner job>:<its version>`.
const failedJob = (ref: string) => `substr(${ref}, 1, instr(${ref}, ':') - 1)`;
const failedVersion = (ref: string) => `CAST(substr(${ref}, instr(${ref}, ':') + 1) AS INTEGER)`;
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
    draft: row.draft === 1,
  };
}

/** The look-check goal a look message is about: its ref is `<goal>:<finished fixes>`. */
export const lookGoal = (ref: string): string => ref.split(":")[0] ?? "";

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
        -- A design that could not be finished: otherwise the owner who wrote product new: hears nothing.
        SELECT 'design_failed', p.id || ':' || p.version, NULL, g.id, NULL, g.title, '', NULL, '', '[]', '[]', 0, NULL,
          '[]', g.updated_at, g.design
        FROM goals g JOIN jobs p ON p.id = g.planner_job_id
        WHERE g.product = 1 AND g.design IS NOT NULL AND g.state = 'draft' AND g.archived = 0 AND ${designGaveUp}
        UNION ALL
        SELECT 'question', CAST(q.id AS TEXT), j.id, NULL, j.number, j.title, q.question, NULL, '', '[]', '[]',
          q.secrets IS NOT NULL, NULL, '[]', q.asked_at, NULL
        FROM job_questions q JOIN jobs j ON j.id = q.job_id LEFT JOIN repositories r ON r.id = j.repository_id
        WHERE q.answer IS NULL AND q.id = (SELECT MAX(id) FROM job_questions WHERE job_id = j.id)
          AND j.lead = 0 AND j.archived = 0 AND ${answerable}
          AND (COALESCE(r.lead_enabled, 0) = 0 OR EXISTS (SELECT 1 FROM lead_settings WHERE paused = 1))
          AND NOT EXISTS (SELECT 1 FROM lead_items i WHERE i.state = 'open' AND i.subject_job_id = j.id)
        UNION ALL
        -- Goal 1 of a product is built: the owner looks at it before the next goal starts. Not while a fix is made.
        SELECT 'look', g.id || ':' || ${finishedFixes}, NULL, g.id, NULL, g.title, ${lookShows}, NULL, '', '[]', '[]',
          0, NULL, '[]', g.updated_at, NULL
        FROM goals g LEFT JOIN goals pg ON pg.id = g.parent_goal_id
        WHERE g.look_check = 1 AND g.looked_at IS NULL AND g.archived = 0 AND ${finishedGoal("g")}
          AND NOT EXISTS (SELECT 1 FROM goals fx WHERE fx.fixes_goal_id = g.id AND fx.archived = 0
            AND fx.state <> 'cancelled' AND NOT ${finishedGoal("fx")})
        UNION ALL
        -- A release proposed and not yet dealt with. Once production is set up it is posted again, offering Release.
        SELECT 'production', pr.id || ':' || CASE WHEN COALESCE(ap.setup_state, 'none') = 'done' THEN 'release' ELSE 'setup' END,
          NULL, pr.goal_id, NULL, r.name, ${proposalShows}, NULL, '', '[]', '[]', 0, NULL, '[]',
          CAST(strftime('%s', pr.proposed_at) AS INTEGER) * 1000, NULL
        FROM app_production_releases pr JOIN repositories r ON r.id = pr.repository_id
        LEFT JOIN app_production ap ON ap.repository_id = pr.repository_id
        WHERE pr.state = 'proposed' AND r.removed = 0
        UNION ALL
        -- A restore offered after a release that failed: its own message, with the Restore database button.
        SELECT 'production', pr.id || ':restore', NULL, pr.goal_id, NULL, r.name, ${proposalShows}, NULL, '', '[]', '[]',
          0, NULL, '[]', CAST(strftime('%s', pr.finished_at) AS INTEGER) * 1000, NULL
        FROM app_production_releases pr JOIN repositories r ON r.id = pr.repository_id
        WHERE pr.restore_state = 'offered' AND r.removed = 0
        UNION ALL
        -- An offer to send the app to Apple's review, until it is tapped, declined or replaced.
        SELECT 'store', s.id, NULL, NULL, NULL, r.name, ${storeShows}, NULL, '', '[]', '[]', 0, NULL, '[]',
          CAST(strftime('%s', s.created_at) AS INTEGER) * 1000, NULL
        FROM app_store_submissions s JOIN repositories r ON r.id = s.repository_id
        LEFT JOIN app_production_releases rel ON rel.id = s.release_id
        WHERE s.state = 'offered' AND r.removed = 0
      ) w
      WHERE NOT EXISTS (SELECT 1 FROM slack_messages m WHERE m.kind = w.kind AND m.ref = w.ref)
      ORDER BY at LIMIT 10
    `)
      .all()
      .map(toPending);
  }

  /** What a message about this showed, whether or not it still waits. Null once it is gone. */
  shown(kind: SlackKind, ref: string): SlackPending | null {
    if (kind === "look") {
      const row = this.db
        .prepare(`
        SELECT 'look' AS kind, ? AS ref, NULL AS job_id, g.id AS goal_id, NULL AS number, g.title,
          ${lookShows} AS question, NULL AS recommendation, '' AS reason, '[]' AS stops, '[]' AS matches,
          0 AS secrets, NULL AS design_version, '[]' AS design_paths
        FROM goals g LEFT JOIN goals pg ON pg.id = g.parent_goal_id
        WHERE g.id = ?`)
        .get(ref, lookGoal(ref));

      return row ? toPending(row) : null;
    }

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
          gp.design_version, ${designPaths} AS design_paths, g.design,
          g.state = 'draft' AND g.archived = 0 AS draft
        FROM goal_plans gp JOIN goals g ON g.id = gp.goal_id
        WHERE gp.id = CAST(? AS INTEGER)`,
      design_failed: `
        SELECT 'design_failed' AS kind, ? AS ref, NULL AS job_id, g.id AS goal_id, NULL AS number, g.title,
          '' AS question, NULL AS recommendation, '' AS reason, '[]' AS stops, '[]' AS matches, 0 AS secrets,
          NULL AS design_version, '[]' AS design_paths, g.design
        FROM goals g WHERE g.planner_job_id = ${failedJob("?1")}`,
      production: `
        SELECT 'production' AS kind, ?1 AS ref, NULL AS job_id, pr.goal_id, NULL AS number, r.name AS title,
          ${proposalShows} AS question, NULL AS recommendation, '' AS reason, '[]' AS stops, '[]' AS matches,
          0 AS secrets, NULL AS design_version, '[]' AS design_paths
        FROM app_production_releases pr JOIN repositories r ON r.id = pr.repository_id
        WHERE pr.id = ${productionRelease("?1")}`,
      store: `
        SELECT 'store' AS kind, ?1 AS ref, NULL AS job_id, NULL AS goal_id, NULL AS number, r.name AS title,
          ${storeShows} AS question, NULL AS recommendation, '' AS reason, '[]' AS stops, '[]' AS matches,
          0 AS secrets, NULL AS design_version, '[]' AS design_paths
        FROM app_store_submissions s JOIN repositories r ON r.id = s.repository_id
        LEFT JOIN app_production_releases rel ON rel.id = s.release_id
        WHERE s.id = ${storeSubmission("?1")}`,
      notice: null,
      look: null,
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

  /** A message that only lets the owner know: it never waits, but a reply in its thread still finds what it is about. */
  noted(message: SlackPosted): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO slack_messages (channel, ts, kind, ref, open, posted_at) VALUES (?, ?, ?, ?, 0, ?)",
      )
      .run(message.channel, message.ts, message.kind, message.ref, this.now());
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

  /** The draft goal whose design failed as this message said, while that failure is still the planner's last word. */
  failedDesignGoal(ref: string): string | null {
    const row = this.db
      .prepare(`
      SELECT g.id FROM goals g JOIN jobs p ON p.id = g.planner_job_id
      WHERE p.id = ${failedJob("?1")} AND p.version = ${failedVersion("?1")} AND g.product = 1 AND g.state = 'draft'
        AND g.archived = 0 AND ${designGaveUp}
    `)
      .get(ref);

    return row ? z.object({ id: z.string() }).parse(row).id : null;
  }

  /** Messages that still look open although what they are about has been dealt with. */
  settled(): (SlackPosted & { outcome: string })[] {
    return this.db
      .prepare(`
      SELECT m.kind, m.ref, m.channel, m.ts,
        CASE COALESCE(i.state, '') WHEN 'allowed' THEN 'You allowed this.' WHEN 'replied' THEN 'You replied.'
          ELSE CASE
            WHEN m.kind = 'production' THEN CASE
              WHEN m.ref LIKE '%:restore' THEN CASE pr.restore_state
                WHEN 'restoring' THEN 'Restoring the database.'
                WHEN 'restored' THEN 'The database was restored.'
                WHEN 'failed' THEN 'The restore failed.'
                ELSE 'This no longer waits for you.'
              END
              WHEN pr.state = 'declined' THEN 'You said not yet.'
              WHEN pr.state = 'superseded' THEN 'A newer release was proposed.'
              WHEN pr.state = 'proposed' AND COALESCE(ap.setup_state, 'none') = 'done' THEN 'Production is set up.'
              WHEN pr.state = 'proposed' THEN 'Setting up production.'
              ELSE 'This was tapped, and the result follows.'
            END
            WHEN m.kind = 'store' THEN CASE
              WHEN s.state = 'declined' THEN 'You said not now, or a newer offer replaced this.'
              WHEN s.state = 'offered' THEN 'This no longer waits for you.'
              ELSE 'This was tapped, and the result follows.'
            END
            WHEN m.kind = 'design_failed' AND fg.state = 'draft' AND fg.archived = 0 THEN 'The planner is trying again.'
            WHEN lg.looked_at IS NOT NULL THEN 'You said it looks right.'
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
      LEFT JOIN goals lg ON m.kind = 'look' AND lg.id = substr(m.ref, 1, instr(m.ref, ':') - 1)
      LEFT JOIN goals fg ON m.kind = 'design_failed' AND fg.planner_job_id = ${failedJob("m.ref")}
      LEFT JOIN jobs fp ON fp.id = fg.planner_job_id
      LEFT JOIN app_production_releases pr ON m.kind = 'production' AND pr.id = ${productionRelease("m.ref")}
      LEFT JOIN app_production ap ON ap.repository_id = pr.repository_id
      LEFT JOIN app_store_submissions s ON m.kind = 'store' AND s.id = ${storeSubmission("m.ref")}
      -- open = 3: a brief changed while its goal was a draft keeps its design link until the goal is approved or ended.
      WHERE (m.open = 3 AND (g.id IS NULL OR g.state <> 'draft' OR g.archived = 1)) OR (m.open = 1 AND CASE m.kind
        WHEN 'brief' THEN g.id IS NULL OR g.state <> 'draft' OR g.archived = 1 OR p.state NOT IN ('ready', 'done')
          OR gp.id <> (SELECT MAX(id) FROM goal_plans WHERE goal_id = g.id)
          OR p.version <> CAST(substr(m.ref, instr(m.ref, ':') + 1) AS INTEGER)
        WHEN 'item' THEN COALESCE(i.state, 'gone') <> 'open'
        -- An older look message stays open after a fix: its Looks right still counts.
        WHEN 'look' THEN lg.id IS NULL OR lg.looked_at IS NOT NULL OR lg.archived = 1 OR lg.state = 'cancelled'
        -- Tried again, or the goal is gone: this failure no longer waits for the owner.
        WHEN 'design_failed' THEN fg.id IS NULL OR fg.state <> 'draft' OR fg.archived = 1
          OR fp.version <> ${failedVersion("m.ref")}
        -- A proposal stops waiting once it is not a proposal. The one that offers Set up production also stops when
        -- setup has started, because then the next message offers Release.
        WHEN 'production' THEN CASE WHEN m.ref LIKE '%:restore' THEN pr.id IS NULL OR pr.restore_state <> 'offered'
          ELSE pr.id IS NULL OR pr.state <> 'proposed'
            OR (m.ref LIKE '%:setup' AND COALESCE(ap.setup_state, 'none') IN ('starting', 'done')) END
        -- An offer stops waiting once it is not offered. Later kinds of store message add their own rule by ref.
        WHEN 'store' THEN s.id IS NULL OR s.state <> 'offered'
        ELSE q.id IS NULL OR q.answer IS NOT NULL OR NOT ${answerable}
          OR q.id <> (SELECT MAX(id) FROM job_questions WHERE job_id = q.job_id)
      END)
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

  /** The message shows how it ended. `linked`: it still links to a design, to be changed again when that goes. */
  closed(channel: string, ts: string, linked = false): void {
    this.db.prepare("UPDATE slack_messages SET open = ? WHERE channel = ? AND ts = ?").run(linked ? 3 : 0, channel, ts);
    // A tap that failed after the loop read this message as settled has put the offer back (untap found it still open
    // and kept it). Its buttons are gone now, so it is forgotten and posted again.
    this.db
      .prepare(
        `DELETE FROM slack_messages WHERE channel = ? AND ts = ? AND kind = 'store' AND channel <> 'unsent'
           AND ref IN (SELECT id FROM app_store_submissions WHERE state = 'offered')`,
      )
      .run(channel, ts);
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
