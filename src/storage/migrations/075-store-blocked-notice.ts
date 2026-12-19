import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 75,
  name: "store-blocked-notice",
  up(db: DatabaseSync): void {
    const has = db
      .prepare("SELECT 1 FROM pragma_table_info('app_store_submissions') WHERE name = 'blocked_notice_at'")
      .get();

    // When the owner was told that a later release could not be sent because this submission is still open.
    if (!has) {
      db.exec("ALTER TABLE app_store_submissions ADD COLUMN blocked_notice_at TEXT");
    }
  },
};
