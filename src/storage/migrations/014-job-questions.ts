import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 14,
  name: "job-questions",
  up(db: DatabaseSync): void {
    // Questions an agent asked and the answers a person gave.
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_questions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES jobs(id),
        generation INTEGER NOT NULL,
        question TEXT NOT NULL,
        asked_at INTEGER NOT NULL,
        answer TEXT,
        answered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS job_questions_job ON job_questions (job_id, id);
    `);
  },
};
