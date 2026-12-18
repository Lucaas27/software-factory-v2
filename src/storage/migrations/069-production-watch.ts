import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 69,
  name: "production-watch",
  up(db: DatabaseSync): void {
    const has = (column: string) =>
      db.prepare("SELECT 1 FROM pragma_table_info('app_production') WHERE name = ?").get(column) !== undefined;

    // The addresses and database the factory last saw in a setup or release marker.
    for (const column of ["api_url", "web_url", "database_id"]) {
      if (!has(column)) {
        db.exec(`ALTER TABLE app_production ADD COLUMN ${column} TEXT`);
      }
    }

    db.exec(`
      -- Where each address check stands. It survives a restart, so an outage is announced once.
      CREATE TABLE IF NOT EXISTS production_uptime (
        repository_id TEXT NOT NULL,
        target TEXT NOT NULL CHECK (target IN ('api', 'web')),
        failures INTEGER NOT NULL DEFAULT 0,
        down_since INTEGER,
        announced_down INTEGER NOT NULL DEFAULT 0 CHECK (announced_down IN (0, 1)),
        checked_at INTEGER NOT NULL,
        PRIMARY KEY (repository_id, target)
      );

      -- Every kind of error seen so far, so only a new kind is told.
      CREATE TABLE IF NOT EXISTS production_error_kinds (
        repository_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK (stage IN ('staging', 'production')),
        fingerprint TEXT NOT NULL,
        sample TEXT NOT NULL,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        announced INTEGER NOT NULL DEFAULT 0 CHECK (announced IN (0, 1)),
        PRIMARY KEY (repository_id, stage, fingerprint)
      );

      -- How far into the logs each check has read.
      CREATE TABLE IF NOT EXISTS production_watch_cursor (
        repository_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK (stage IN ('staging', 'production')),
        read_to INTEGER NOT NULL,
        PRIMARY KEY (repository_id, stage)
      );

      -- Which usage warnings were given, per day, month or storage step, so none is repeated.
      CREATE TABLE IF NOT EXISTS usage_warnings (
        metric TEXT NOT NULL,
        period TEXT NOT NULL,
        level INTEGER NOT NULL,
        warned_at INTEGER NOT NULL,
        PRIMARY KEY (metric, period, level)
      );
    `);

    // The allowed token names are part of the table, so the two read tokens mean a new table. Skipped when done.
    const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stored_tokens'").get() as {
      sql: string;
    };

    if (!table.sql.includes("expo_read")) {
      db.exec(`
        CREATE TABLE stored_tokens_next (
          name TEXT PRIMARY KEY CHECK (name IN (
            'claude_oauth', 'codex_api_key', 'copilot_token', 'github_account', 'github_read', 'github_publish',
            'bitbucket_publish', 'slack_bot', 'slack_app', 'cloudflare', 'expo', 'resend', 'app_store_connect_key',
            'app_store_connect_key_id', 'app_store_connect_issuer', 'cloudflare_read', 'expo_read'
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
