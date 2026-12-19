import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 71,
  name: "store-offer-listing",
  up(db: DatabaseSync): void {
    const hasColumn = db
      .prepare("SELECT 1 FROM pragma_table_info('app_store_submissions') WHERE name = 'listing'")
      .get();

    // What the offer showed (name, age rating, screenshots) as JSON, so its message can be built again without GitHub.
    if (hasColumn === undefined) {
      db.exec("ALTER TABLE app_store_submissions ADD COLUMN listing TEXT");
    }
  },
};
