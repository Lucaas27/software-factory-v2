import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 19,
  name: "stored-tokens",
  up(db: DatabaseSync): void {
    // Tokens entered in Settings instead of the environment. Values are sealed with FACTORY_SECRET_KEY.
    db.exec(`
      CREATE TABLE IF NOT EXISTS stored_tokens (
        name TEXT PRIMARY KEY CHECK (name IN ('claude_oauth', 'github_read', 'github_publish', 'bitbucket_publish')),
        sealed TEXT NOT NULL,
        hint TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  },
};
