import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 40,
  name: "codex-and-copilot-tokens",
  up(db: DatabaseSync): void {
    // A key for Codex and a token for Copilot join the others. A CHECK cannot be altered, so the table is rebuilt.
    db.exec(`
      CREATE TABLE stored_tokens_next (
        name TEXT PRIMARY KEY CHECK (name IN ('claude_oauth', 'codex_api_key', 'copilot_token', 'github_account',
          'github_read', 'github_publish', 'bitbucket_publish')),
        sealed TEXT NOT NULL,
        hint TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO stored_tokens_next SELECT name, sealed, hint, updated_at FROM stored_tokens;
      DROP TABLE stored_tokens;
      ALTER TABLE stored_tokens_next RENAME TO stored_tokens;
    `);
  },
};
