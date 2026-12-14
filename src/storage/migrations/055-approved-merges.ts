import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 55,
  name: "approved-merges",
  up(db: DatabaseSync): void {
    // Set when a person asked for the pull request to be merged, rather than the delivery mode.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('job_deliveries') WHERE name = 'approved'").get()) {
      db.exec("ALTER TABLE job_deliveries ADD COLUMN approved INTEGER NOT NULL DEFAULT 0");
    }
  },
};
