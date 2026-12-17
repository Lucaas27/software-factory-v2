import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 60,
  name: "slack-chat",
  up(db: DatabaseSync): void {
    const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stored_tokens'").get() as {
      sql: string;
    };

    // The allowed names are part of the table, so two more of them mean a new table.
    if (!table.sql.includes("slack_bot")) {
      db.exec(`
        CREATE TABLE stored_tokens_next (
          name TEXT PRIMARY KEY CHECK (name IN (
            'claude_oauth', 'codex_api_key', 'copilot_token', 'github_account', 'github_read', 'github_publish',
            'bitbucket_publish', 'slack_bot', 'slack_app'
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

    db.exec(`
      CREATE TABLE IF NOT EXISTS slack_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        owner TEXT,
        -- Why the connection to Slack is not working, in Slack's short words. Null while it works.
        problem TEXT
      );
      INSERT OR IGNORE INTO slack_settings (id) VALUES (1);

      -- Which message in Slack is about what. "ref" is a lead item's id, or a job's question by its number.
      CREATE TABLE IF NOT EXISTS slack_messages (
        channel TEXT NOT NULL,
        ts TEXT NOT NULL,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL,
        open INTEGER NOT NULL DEFAULT 1,
        posted_at INTEGER NOT NULL,
        PRIMARY KEY (channel, ts)
      ) WITHOUT ROWID;
      CREATE UNIQUE INDEX IF NOT EXISTS slack_messages_about ON slack_messages (kind, ref);

      -- Events already handled: Slack delivers one again when it is not sure the first arrived.
      CREATE TABLE IF NOT EXISTS slack_seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
    `);
  },
};
