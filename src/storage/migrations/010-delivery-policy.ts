import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 10,
  name: "delivery-policy",
  up(db: DatabaseSync): void {
    // Delivery policy: widen the settings check, add a per-repository override, record the policy that
    // applied to each attempt and store what an attempt delivered. Each step tolerates an existing column.
    const hasColumn = (table: string, column: string) => Boolean(
      db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column),
    );

    db.exec(`
      CREATE TABLE execution_settings_v10 (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL CHECK (version >= 1),
        max_concurrent INTEGER NOT NULL CHECK (max_concurrent BETWEEN 1 AND 32),
        enabled_providers TEXT NOT NULL CHECK (json_valid(enabled_providers)),
        delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('manual', 'open_pr', 'auto_merge'))
      );
      INSERT INTO execution_settings_v10
        SELECT id, version, max_concurrent, enabled_providers, delivery_mode FROM execution_settings;
      DROP TABLE execution_settings;
      ALTER TABLE execution_settings_v10 RENAME TO execution_settings;
    `);

    if (!hasColumn("repositories", "delivery_mode")) {
      db.exec(`
        ALTER TABLE repositories ADD COLUMN delivery_mode TEXT
          CHECK (delivery_mode IS NULL OR delivery_mode IN ('manual', 'open_pr', 'auto_merge'));
      `);
    }

    if (!hasColumn("job_attempts", "delivery_mode")) {
      db.exec(`
        ALTER TABLE job_attempts ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'manual'
          CHECK (delivery_mode IN ('manual', 'open_pr', 'auto_merge'));
      `);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS job_deliveries (
        job_id TEXT NOT NULL REFERENCES jobs(id),
        generation INTEGER NOT NULL CHECK (generation > 0),
        status TEXT NOT NULL CHECK (status IN ('no_changes', 'pull_request_open', 'merged', 'not_merged', 'failed')),
        branch TEXT NOT NULL,
        head_sha TEXT,
        pull_request_url TEXT,
        pull_request_number INTEGER,
        detail TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, generation)
      );
    `);
  },
};
