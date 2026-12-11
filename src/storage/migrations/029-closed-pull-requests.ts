import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 29,
  name: "closed-pull-requests",
  up(db: DatabaseSync): void {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('job_deliveries') WHERE name = 'closed'").get()) {
      // The pull request was closed on its host without being merged.
      db.exec("ALTER TABLE job_deliveries ADD COLUMN closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1))");
    }
  },
};
