import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 39,
  name: "new-project-goals",
  up(db: DatabaseSync): void {
    // Goals for a project that has no repository yet, and what their planner decided before there was one.
    for (const [table, column, type] of [
      ["goals", "new_project", "INTEGER NOT NULL DEFAULT 0"],
      ["goals", "discussing", "INTEGER NOT NULL DEFAULT 0"],
      ["goal_plans", "decisions", "TEXT"],
    ]) {
      if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }
  },
};
