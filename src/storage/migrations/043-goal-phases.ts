import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 43,
  name: "goal-phases",
  up(db: DatabaseSync): void {
    // A goal too large for one plan is split into phases: goals of their own, in order, under the goal that was split.
    for (const [column, type] of [
      ["parent_goal_id", "TEXT"],
      ["phase", "INTEGER"],
    ]) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('goals') WHERE name = ?").get(column)) {
        db.exec(`ALTER TABLE goals ADD COLUMN ${column} ${type}`);
      }
    }

    db.exec("CREATE INDEX IF NOT EXISTS goals_parent ON goals (parent_goal_id, phase)");
  },
};
