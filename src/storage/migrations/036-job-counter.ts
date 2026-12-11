import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 36,
  name: "job-counter",
  up(db: DatabaseSync): void {
    // Jobs can be deleted, so the highest number is remembered: a number is never given to a second job.
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_counter (id INTEGER PRIMARY KEY CHECK (id = 1), last INTEGER NOT NULL);
      INSERT OR IGNORE INTO job_counter (id, last) VALUES (1, 0);
      UPDATE job_counter SET last = MAX(last, (SELECT COALESCE(MAX(number), 0) FROM jobs));
      DROP TRIGGER IF EXISTS jobs_number;
      CREATE TRIGGER jobs_number AFTER INSERT ON jobs WHEN NEW.number IS NULL
      BEGIN
        UPDATE job_counter SET last = last + 1;
        UPDATE jobs SET number = (SELECT last FROM job_counter) WHERE id = NEW.id;
      END;
    `);
  },
};
