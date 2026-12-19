import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 70,
  name: "store-launch",
  up(db: DatabaseSync): void {
    const hasColumn = db.prepare("SELECT 1 FROM pragma_table_info('goals') WHERE name = 'store_launch'").get();

    // A goal that prepares the app for the App Store, started with the launch command.
    if (hasColumn === undefined) {
      db.exec("ALTER TABLE goals ADD COLUMN store_launch INTEGER NOT NULL DEFAULT 0");
    }

    db.exec(`
      -- Each time an app goes to Apple's review. Times are ISO strings; the factory never holds Apple's key,
      -- the repository's workflow does, and this table only remembers where the review stands.
      CREATE TABLE IF NOT EXISTS app_store_submissions (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        release_id TEXT NOT NULL,
        sha TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('offered', 'auto')),
        state TEXT NOT NULL CHECK (state IN (
          'offered', 'submitting', 'waiting_for_build', 'in_review', 'approved', 'rejected', 'cancelled', 'failed',
          'declined'
        )),
        version TEXT,
        app_id TEXT,
        after_time TEXT,
        comment_after INTEGER NOT NULL DEFAULT 0,
        dispatched_at TEXT,
        next_check_at TEXT,
        tries INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- One open submission per app, so two taps or two rounds cannot start two reviews.
      CREATE UNIQUE INDEX IF NOT EXISTS app_store_submissions_open
        ON app_store_submissions (repository_id)
        WHERE state IN ('offered', 'submitting', 'waiting_for_build', 'in_review');
    `);

    // The allowed token names are part of the table, so the review contact means a new table. Skipped when done.
    const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stored_tokens'").get() as {
      sql: string;
    };

    if (!table.sql.includes("app_review_contact")) {
      db.exec(`
        CREATE TABLE stored_tokens_next (
          name TEXT PRIMARY KEY CHECK (name IN (
            'claude_oauth', 'codex_api_key', 'copilot_token', 'github_account', 'github_read', 'github_publish',
            'bitbucket_publish', 'slack_bot', 'slack_app', 'cloudflare', 'expo', 'resend', 'app_store_connect_key',
            'app_store_connect_key_id', 'app_store_connect_issuer', 'cloudflare_read', 'expo_read',
            'app_review_contact'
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
