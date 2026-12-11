import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 38,
  name: "agent-limits",
  up(db: DatabaseSync): void {
    // What each agent last said about its usage limits, and until when its jobs wait.
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_limits (
        provider TEXT PRIMARY KEY CHECK (provider IN ('claude', 'codex', 'copilot')),
        windows TEXT NOT NULL,
        paused_until INTEGER,
        updated_at INTEGER NOT NULL
      );
    `);
  },
};
