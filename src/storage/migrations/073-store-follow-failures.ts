import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 73,
  name: "store-follow-failures",
  up(db: DatabaseSync): void {
    const has = (name: string) =>
      db.prepare("SELECT 1 FROM pragma_table_info('app_store_submissions') WHERE name = ?").get(name) !== undefined;

    // Checks of a row in review that could not read Apple's state, in a row; a good check starts the count again.
    if (!has("check_fails")) {
      db.exec("ALTER TABLE app_store_submissions ADD COLUMN check_fails INTEGER NOT NULL DEFAULT 0");
    }

    // When the runs of this row first could not be started, in a row; null while they start.
    if (!has("dispatch_failing_since")) {
      db.exec("ALTER TABLE app_store_submissions ADD COLUMN dispatch_failing_since TEXT");
    }
  },
};
