import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 41,
  name: "auto-release",
  up(db: DatabaseSync): void {
    // A repository can release by itself, after each finished goal and once a week.
    const hasAutoRelease = db
      .prepare("SELECT 1 FROM pragma_table_info('repositories') WHERE name = 'auto_release'")
      .get();

    if (!hasAutoRelease) {
      db.exec(
        "ALTER TABLE repositories ADD COLUMN auto_release INTEGER NOT NULL DEFAULT 0 CHECK (auto_release IN (0, 1))",
      );
    }
  },
};
