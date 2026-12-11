import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 44,
  name: "git-identity",
  up(db: DatabaseSync): void {
    // Who agents commit as. One row, set in Settings; with no row the worker's default applies.
    db.exec(`
      CREATE TABLE IF NOT EXISTS git_identity (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT
    `);
  },
};
