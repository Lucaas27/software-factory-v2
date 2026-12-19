import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 74,
  name: "store-fix-goal",
  up(db: DatabaseSync): void {
    const has = db.prepare("SELECT 1 FROM pragma_table_info('app_store_submissions') WHERE name = 'fix_goal_id'").get();

    // The goal made from the owner's reply to this row's rejection, so a second reply does not make a second goal.
    if (!has) {
      db.exec("ALTER TABLE app_store_submissions ADD COLUMN fix_goal_id TEXT");
    }
  },
};
