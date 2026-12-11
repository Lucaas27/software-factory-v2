import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 42,
  name: "goal-planner-agent",
  up(db: DatabaseSync): void {
    // A goal's planner can be a different agent from the one that builds its jobs. Null means the same one.
    for (const column of ["planner_provider", "planner_model", "planner_effort"]) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('goals') WHERE name = ?").get(column)) {
        db.exec(`ALTER TABLE goals ADD COLUMN ${column} TEXT`);
      }
    }
  },
};
