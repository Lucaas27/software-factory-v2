import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 33,
  name: "model-defaults",
  up(db: DatabaseSync): void {
    // The model and effort used when a job does not name its own.
    db.exec(`
      CREATE TABLE IF NOT EXISTS model_defaults (
        provider TEXT PRIMARY KEY CHECK (provider IN ('claude', 'codex', 'copilot')),
        model TEXT,
        effort TEXT
      );
    `);
  },
};
