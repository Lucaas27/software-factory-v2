import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 8,
  name: "execution-settings",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE execution_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL CHECK (version >= 1),
        max_concurrent INTEGER NOT NULL CHECK (max_concurrent BETWEEN 1 AND 32),
        enabled_providers TEXT NOT NULL CHECK (json_valid(enabled_providers)),
        delivery_mode TEXT NOT NULL CHECK (delivery_mode = 'manual')
      );
      INSERT INTO execution_settings (id, version, max_concurrent, enabled_providers, delivery_mode)
      VALUES (1, 1, 2, '["claude","codex","copilot"]', 'manual');
    `);
  },
};
