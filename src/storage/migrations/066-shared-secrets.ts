import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 66,
  name: "shared-secrets",
  up(db: DatabaseSync): void {
    const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stored_tokens'").get() as {
      sql: string;
    };

    // The allowed names are part of the table, so six more of them mean a new table. Skipped when already done.
    if (!table.sql.includes("app_store_connect_issuer")) {
      db.exec(`
        CREATE TABLE stored_tokens_next (
          name TEXT PRIMARY KEY CHECK (name IN (
            'claude_oauth', 'codex_api_key', 'copilot_token', 'github_account', 'github_read', 'github_publish',
            'bitbucket_publish', 'slack_bot', 'slack_app', 'cloudflare', 'expo', 'resend', 'app_store_connect_key',
            'app_store_connect_key_id', 'app_store_connect_issuer'
          )),
          sealed TEXT NOT NULL,
          hint TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO stored_tokens_next SELECT name, sealed, hint, updated_at FROM stored_tokens;
        DROP TABLE stored_tokens;
        ALTER TABLE stored_tokens_next RENAME TO stored_tokens;
      `);
    }
  },
};
