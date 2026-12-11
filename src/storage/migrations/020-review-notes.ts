import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 20,
  name: "review-notes",
  up(db: DatabaseSync): void {
    // Why a job is in review: what the agent was unsure about, and the feedback a person sent back with.
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_review_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('unsure', 'rework')),
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS job_review_notes_job ON job_review_notes (job_id, id);
    `);
  },
};
