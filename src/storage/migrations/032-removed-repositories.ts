import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 32,
  name: "removed-repositories",
  up(db: DatabaseSync): void {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('repositories') WHERE name = 'removed'").get()) {
      // A removed repository keeps its row, so the history of its jobs and releases still makes sense.
      db.exec("ALTER TABLE repositories ADD COLUMN removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))");
    }
  },
};
