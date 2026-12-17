import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 64,
  name: "merge-anyway-and-more-time",
  up(db: DatabaseSync): void {
    const missing = (table: string, column: string) =>
      !db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column);

    // The question was whether to merge work whose checks did not pass.
    if (missing("lead_items", "unchecked")) {
      db.exec("ALTER TABLE lead_items ADD COLUMN unchecked INTEGER NOT NULL DEFAULT 0");
    }
    // The owner said to merge this commit although its checks did not pass.
    if (missing("job_deliveries", "unchecked")) {
      db.exec("ALTER TABLE job_deliveries ADD COLUMN unchecked INTEGER NOT NULL DEFAULT 0");
    }
    if (missing("job_attempts", "timed_out")) {
      db.exec(`
        ALTER TABLE job_attempts ADD COLUMN timed_out INTEGER NOT NULL DEFAULT 0;
        -- Until now only the worker's note said so.
        UPDATE job_attempts SET timed_out = 1 WHERE state IN ('failed', 'interrupted') AND EXISTS (
          SELECT 1 FROM job_notes n WHERE n.job_id = job_attempts.job_id AND n.generation = job_attempts.generation
            AND n.source = 'worker' AND n.text LIKE 'The job failed: Agent process timed out%'
        );
      `);
    }
  },
};
