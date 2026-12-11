import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 16,
  name: "held-jobs-and-enabled-repositories",
  up(db: DatabaseSync): void {
    const hasColumn = (table: string, column: string) => Boolean(
      db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column),
    );

    // A held job is queued but not claimed until a person releases it. A disabled repository stays in
    // the database with its history and is hidden from the repository dropdown.
    if (!hasColumn("jobs", "held")) {
      db.exec("ALTER TABLE jobs ADD COLUMN held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1))");
    }

    if (!hasColumn("repositories", "enabled")) {
      db.exec("ALTER TABLE repositories ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))");
    }

    db.exec("CREATE INDEX IF NOT EXISTS jobs_repository_created ON jobs (repository_id, created_at, id)");
  },
};
