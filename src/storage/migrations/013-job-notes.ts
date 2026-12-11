import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 13,
  name: "job-notes",
  up(db: DatabaseSync): void {
    // Plain-language progress notes. Kept apart from job_events, whose sequence is the job version.
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES jobs(id),
        generation INTEGER NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('worker', 'agent')),
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS job_notes_job ON job_notes (job_id, id);
    `);
  },
};
