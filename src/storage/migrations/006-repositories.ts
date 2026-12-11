import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 6,
  name: "repositories",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE repositories (
        id TEXT PRIMARY KEY NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('github', 'bitbucket')),
        owner TEXT NOT NULL COLLATE NOCASE,
        name TEXT NOT NULL COLLATE NOCASE,
        default_branch TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (provider, owner, name)
      );
    `);
  },
};
