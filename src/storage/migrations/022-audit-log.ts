import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 22,
  name: "audit-log",
  up(db: DatabaseSync): void {
    // What people did in the dashboard besides moving jobs (those are in job_events): settings, repositories,
    // tokens, releases, answers. Never holds secret values.
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        actor TEXT NOT NULL CHECK (actor IN ('you', 'worker', 'factory')),
        action TEXT NOT NULL,
        summary TEXT NOT NULL,
        job_id TEXT,
        repository_id TEXT
      );
      CREATE INDEX IF NOT EXISTS audit_log_at ON audit_log (at);
    `);
  },
};
