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
    add("repositories", "lead_enabled", "INTEGER NOT NULL DEFAULT 0");
    add("repositories", "lead_provider", "TEXT");
    add("repositories", "lead_model", "TEXT");
    add("repositories", "lead_effort", "TEXT");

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
        question TEXT NOT NULL,
        recommendation TEXT,
        reason TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'allowed', 'replied', 'closed')),
        reply TEXT,
        created_at INTEGER NOT NULL,
        closed_at INTEGER,
        CHECK ((subject_job_id IS NULL) <> (subject_goal_id IS NULL))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS lead_items_open ON lead_items (subject) WHERE state = 'open';

      CREATE TABLE IF NOT EXISTS lead_resets (subject TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);

    // The lead merges by itself, so it goes off with the setting that allows that. It stays off until switched on.
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS lead_off_with_repository AFTER UPDATE OF delivery_mode ON repositories
      WHEN NEW.lead_enabled = 1 AND COALESCE(
        NEW.delivery_mode, (SELECT delivery_mode FROM execution_settings WHERE id = 1)
      ) <> 'auto_merge'
      BEGIN
        UPDATE repositories SET lead_enabled = 0 WHERE id = NEW.id;
      END;
      CREATE TRIGGER IF NOT EXISTS lead_off_with_settings AFTER UPDATE OF delivery_mode ON execution_settings
      WHEN NEW.delivery_mode <> 'auto_merge'
      BEGIN
        UPDATE repositories SET lead_enabled = 0 WHERE delivery_mode IS NULL;
      END;
    `);
  },
};
