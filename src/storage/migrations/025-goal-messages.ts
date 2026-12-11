import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 25,
  name: "goal-messages",
  up(db: DatabaseSync): void {
    // The goal chat: the person's messages and the planner's replies (each plan's summary).
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL REFERENCES goals(id),
        author TEXT NOT NULL CHECK (author IN ('you', 'planner')),
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS goal_messages_goal ON goal_messages (goal_id, id);
    `);
  },
};
