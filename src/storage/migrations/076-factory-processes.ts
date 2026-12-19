import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 76,
  name: "factory-processes",
  up(db: DatabaseSync): void {
    // The commit the worker said it runs, and when it last said so. The dashboard knows its own from its image.
    db.exec(`CREATE TABLE IF NOT EXISTS factory_processes (
      name TEXT PRIMARY KEY CHECK (name IN ('worker')),
      commit_sha TEXT NOT NULL,
      seen_at TEXT NOT NULL
    )`);
  },
};
