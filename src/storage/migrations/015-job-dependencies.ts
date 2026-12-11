import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 15,
  name: "job-dependencies",
  up(db: DatabaseSync): void {
    // A job waits for the jobs listed here. No worker claims it until each one is done.
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_dependencies (
        job_id TEXT NOT NULL REFERENCES jobs(id),
        depends_on_job_id TEXT NOT NULL REFERENCES jobs(id),
        PRIMARY KEY (job_id, depends_on_job_id),
        CHECK (job_id <> depends_on_job_id)
      );
      CREATE INDEX IF NOT EXISTS job_dependencies_target ON job_dependencies (depends_on_job_id);
    `);
  },
};
