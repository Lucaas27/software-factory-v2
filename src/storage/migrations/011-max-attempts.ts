import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 11,
  name: "max-attempts",
  up(db: DatabaseSync): void {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('execution_settings') WHERE name = 'max_attempts'").get()) {
      db.exec(`
        ALTER TABLE execution_settings ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3
          CHECK (max_attempts BETWEEN 1 AND 20);
      `);
    }
  },
};
