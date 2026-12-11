import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 31,
  name: "conflicts",
  up(db: DatabaseSync): void {
    // Whether the host says a pull request conflicts, and the jobs a person has asked to have that fixed for.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('job_deliveries') WHERE name = 'conflicting'").get()) {
      db.exec(
        "ALTER TABLE job_deliveries ADD COLUMN conflicting INTEGER NOT NULL DEFAULT 0 CHECK (conflicting IN (0, 1))",
      );
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS conflict_fixes (
        job_id TEXT PRIMARY KEY REFERENCES jobs(id),
        branch TEXT NOT NULL,
        pull_request_url TEXT NOT NULL,
        pull_request_number INTEGER NOT NULL
      );
    `);
  },
};
