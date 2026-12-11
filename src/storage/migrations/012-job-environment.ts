import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 12,
  name: "job-environment",
  up(db: DatabaseSync): void {
    // Per-job environment variables, sealed with FACTORY_SECRET_KEY. The value never appears in plain text.
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_environment (
        job_id TEXT NOT NULL REFERENCES jobs(id),
        name TEXT NOT NULL,
        sealed TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, name)
      );
    `);
  },
};
