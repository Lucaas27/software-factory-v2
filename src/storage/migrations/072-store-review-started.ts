import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 72,
  name: "store-review-started",
  up(db: DatabaseSync): void {
    const hasColumn = db
      .prepare("SELECT 1 FROM pragma_table_info('app_store_submissions') WHERE name = 'review_started_at'")
      .get();

    // When Apple first had the app for review, so the 14-day limit counts from then and not from an old offer.
    if (hasColumn === undefined) {
      db.exec("ALTER TABLE app_store_submissions ADD COLUMN review_started_at TEXT");
    }
  },
};
