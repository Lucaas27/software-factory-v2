import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 59,
  name: "lead-agent",
  up(db: DatabaseSync): void {
    const add = (table: string, column: string, type: string) => {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];

      if (!columns.some((existing) => existing.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    };

    // A run of the lead agent is a job of its own kind: the worker runs it, and no page lists it as work.
    add("jobs", "lead", "INTEGER NOT NULL DEFAULT 0");
    // The failed job this one was made from. That job is replaced, and no longer counts for its goal.
    add("jobs", "split_from", "TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS jobs_split_from ON jobs (split_from) WHERE split_from IS NOT NULL");
    add("repositories", "lead_enabled", "INTEGER NOT NULL DEFAULT 0");
    add("repositories", "lead_provider", "TEXT");
    add("repositories", "lead_model", "TEXT");
    add("repositories", "lead_effort", "TEXT");
    // What the lead wrote in the owner's place, so it is never taken for the owner's.
    add("goal_messages", "by_lead", "INTEGER NOT NULL DEFAULT 0");
    add("job_review_notes", "by_lead", "INTEGER NOT NULL DEFAULT 0");
    add("job_questions", "by_lead", "INTEGER NOT NULL DEFAULT 0");
    // The lead asked for this merge, so pausing the lead cancels it.
    add("job_deliveries", "lead_merge", "INTEGER NOT NULL DEFAULT 0");
    // The owner's messages up to this one no longer keep the plan from the lead.
    add("goals", "handed_over_after", "INTEGER NOT NULL DEFAULT 0");

    // `subject` is "job:<id>" or "goal:<id>". A run or an item belongs to exactly one.
    db.exec(`
      CREATE TABLE IF NOT EXISTS lead_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        paused INTEGER NOT NULL DEFAULT 0,
        runs_per_day INTEGER NOT NULL DEFAULT 60
      );
      INSERT OR IGNORE INTO lead_settings (id) VALUES (1);

      CREATE TABLE IF NOT EXISTS lead_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
        subject TEXT NOT NULL,
        subject_job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
        subject_goal_id TEXT REFERENCES goals(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('review', 'plan', 'question', 'failure')),
        version INTEGER NOT NULL,
        generation INTEGER,
        head_sha TEXT,
        material TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'reported', 'applied', 'dropped', 'failed')),
        decision TEXT,
        action TEXT,
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        CHECK ((subject_job_id IS NULL) <> (subject_goal_id IS NULL))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS lead_runs_open ON lead_runs (subject) WHERE state IN ('queued', 'reported');
      CREATE INDEX IF NOT EXISTS lead_runs_created ON lead_runs (created_at);

      CREATE TABLE IF NOT EXISTS lead_items (
        id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        subject_job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
        subject_goal_id TEXT REFERENCES goals(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        stops TEXT NOT NULL DEFAULT '[]',
        matches TEXT NOT NULL DEFAULT '[]',
        -- The stops the lead raised itself, and what they were raised about: a commit, or a plan or question as it stood.
        judged TEXT NOT NULL DEFAULT '[]',
        about TEXT NOT NULL DEFAULT '',
        question TEXT NOT NULL,
        recommendation TEXT,
        reason TEXT NOT NULL,
        version INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'allowed', 'replied', 'closed')),
        reply TEXT,
        created_at INTEGER NOT NULL,
        closed_at INTEGER,
        CHECK ((subject_job_id IS NULL) <> (subject_goal_id IS NULL))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS lead_items_open ON lead_items (subject) WHERE state = 'open';

      CREATE TABLE IF NOT EXISTS lead_resets (subject TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);
  },
};
