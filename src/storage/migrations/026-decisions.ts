import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 26,
  name: "decisions",
  up(db: DatabaseSync): void {
    // The Reference page: decisions agents and people record, and notes people write. Agents read them.
    db.exec(`
      CREATE TABLE IF NOT EXISTS decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repository_id TEXT NOT NULL REFERENCES repositories(id),
        job_id TEXT REFERENCES jobs(id),
        kind TEXT NOT NULL CHECK (kind IN ('decision', 'note')),
        author TEXT NOT NULL CHECK (author IN ('agent', 'you')),
        title TEXT NOT NULL,
        context TEXT NOT NULL,
        decision TEXT NOT NULL,
        consequences TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS decisions_repository ON decisions (repository_id, archived, id);
    `);
  },
};
