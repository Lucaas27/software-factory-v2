import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 65,
  name: "design-stage",
  up(db: DatabaseSync): void {
    const missing = (table: string, column: string) =>
      !db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column);

    if (missing("goals", "design")) {
      db.exec("ALTER TABLE goals ADD COLUMN design TEXT NULL CHECK (design IN ('new', 'existing'))");
    }
    // Set on the goal that builds the sample-data app: the next one waits until the owner says it looks right.
    if (missing("goals", "look_check")) {
      db.exec("ALTER TABLE goals ADD COLUMN look_check INTEGER NOT NULL DEFAULT 0");
    }
    if (missing("goals", "looked_at")) {
      db.exec("ALTER TABLE goals ADD COLUMN looked_at INTEGER NULL");
    }
    if (missing("goals", "fixes_goal_id")) {
      db.exec("ALTER TABLE goals ADD COLUMN fixes_goal_id TEXT NULL");
    }
    if (missing("goal_plans", "design_version")) {
      db.exec("ALTER TABLE goal_plans ADD COLUMN design_version INTEGER NULL");
    }
    // A version stays null while its files are staged, so a pack still being written is never shown.
    db.exec(`
      CREATE TABLE IF NOT EXISTS design_files (
        goal_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        version INTEGER NULL,
        path TEXT NOT NULL,
        bytes BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, generation, path)
      );
      CREATE INDEX IF NOT EXISTS design_files_goal ON design_files (goal_id, version);
    `);
  },
};
