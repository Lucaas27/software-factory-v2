import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 79,
  name: "staging-links",
  up(db: DatabaseSync): void {
    // Where an app's staging website and phone app (as a web page) were last published, for the look message.
    for (const column of ["staging_web_url", "staging_phone_url"]) {
      const has = db.prepare("SELECT 1 FROM pragma_table_info('repositories') WHERE name = ?").get(column);

      if (!has) {
        db.exec(`ALTER TABLE repositories ADD COLUMN ${column} TEXT`);
      }
    }
  },
};
