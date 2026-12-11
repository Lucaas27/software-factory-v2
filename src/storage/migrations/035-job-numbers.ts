import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 35,
  name: "job-numbers",
  up(db: DatabaseSync): void {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'number'").get()) {
      // A short number people can point at. Existing jobs are numbered oldest first.
      db.exec(`
        ALTER TABLE jobs ADD COLUMN number INTEGER;
        WITH ranked AS (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS position FROM jobs)
        UPDATE jobs SET number = ranked.position FROM ranked WHERE jobs.id = ranked.id;
        CREATE UNIQUE INDEX jobs_number_unique ON jobs (number);
        CREATE TRIGGER jobs_number AFTER INSERT ON jobs WHEN NEW.number IS NULL
        BEGIN
          UPDATE jobs SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM jobs) WHERE id = NEW.id;
        END;
      `);
    }
  },
};
