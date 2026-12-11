import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 9,
  name: "job-change-type",
  up(db: DatabaseSync): void {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'change_type'").get()) {
      db.exec(`
        ALTER TABLE jobs ADD COLUMN change_type TEXT NOT NULL DEFAULT 'chore' CHECK (
          change_type IN ('feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'build', 'ci', 'chore', 'style', 'revert')
        );
      `);
    }
  },
};
