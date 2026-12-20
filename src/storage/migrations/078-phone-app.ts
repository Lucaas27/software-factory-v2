import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 78,
  name: "phone-app",
  up(db: DatabaseSync): void {
    // Every app so far has a phone app. A product made without one is marked 0 when it is approved.
    const has = db.prepare("SELECT 1 FROM pragma_table_info('repositories') WHERE name = 'phone_app'").get();

    if (!has) {
      db.exec("ALTER TABLE repositories ADD COLUMN phone_app INTEGER NOT NULL DEFAULT 1 CHECK (phone_app IN (0, 1))");
    }
  },
};
