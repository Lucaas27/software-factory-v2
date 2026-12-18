import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 67,
  name: "app-releases",
  up(db: DatabaseSync): void {
    const has = (column: string) =>
      db.prepare("SELECT 1 FROM pragma_table_info('repositories') WHERE name = ?").get(column) !== undefined;

    // An app repository comes from the template; the release watcher follows only those.
    if (!has("app_template")) {
      db.exec(
        "ALTER TABLE repositories ADD COLUMN app_template INTEGER NOT NULL DEFAULT 0 CHECK (app_template IN (0, 1))",
      );
    }

    // The newest commit already announced in Slack.
    if (!has("released_sha")) {
      db.exec("ALTER TABLE repositories ADD COLUMN released_sha TEXT");
    }
  },
};
