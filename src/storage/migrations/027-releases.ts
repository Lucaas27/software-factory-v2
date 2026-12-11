import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 27,
  name: "releases",
  up(db: DatabaseSync): void {
    // Releases cut from merged jobs, and which jobs each one included (a job is released once).
    db.exec(`
      CREATE TABLE IF NOT EXISTS releases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repository_id TEXT NOT NULL REFERENCES repositories(id),
        version TEXT NOT NULL,
        notes TEXT NOT NULL,
        url TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE (repository_id, version)
      );
      CREATE TABLE IF NOT EXISTS release_jobs (
        job_id TEXT PRIMARY KEY REFERENCES jobs(id),
        release_id INTEGER NOT NULL REFERENCES releases(id)
      );
    `);
  },
};
