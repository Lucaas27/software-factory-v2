import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 54,
  name: "job-next-attempt",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_next_attempt (
        job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
        mode TEXT NOT NULL CHECK (mode IN ('redeliver', 'start_over'))
      )
    `);
    const columns = db
      .prepare("PRAGMA table_info(job_attempts)")
      .all()
      .map((column) => column.name);

    // Which attempts only sent saved commits again: they added no work of their own.
    if (!columns.includes("redelivery")) {
      db.exec("ALTER TABLE job_attempts ADD COLUMN redelivery INTEGER NOT NULL DEFAULT 0");
    }
  },
};
