import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 45,
  name: "repository-secrets",
  up(db: DatabaseSync): void {
    // Variables every job of a repository gets. Sealed like a job's own; only their names are ever shown.
    db.exec(`
      CREATE TABLE IF NOT EXISTS repository_secrets (
        repository_id TEXT NOT NULL,
        name TEXT NOT NULL,
        sealed TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (repository_id, name)
      ) STRICT
    `);
  },
};
