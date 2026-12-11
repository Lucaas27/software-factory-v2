import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 21,
  name: "repository-checks",
  up(db: DatabaseSync): void {
    // Commands that must pass before a job reaches Review, as a JSON array of strings.
    const columns = db.prepare("PRAGMA table_info(repositories)").all() as { name: string }[];

    if (!columns.some((column) => column.name === "checks")) {
      db.exec("ALTER TABLE repositories ADD COLUMN checks TEXT NOT NULL DEFAULT '[]'");
    }
  },
};
