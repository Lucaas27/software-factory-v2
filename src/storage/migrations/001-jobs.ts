import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 1,
  name: "jobs",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'copilot')),
        worker_id TEXT,
        state TEXT NOT NULL CHECK (
          state IN ('queued', 'claimed', 'working', 'waiting', 'verifying',
                    'ready', 'done', 'failed', 'stopped', 'interrupted')
        ),
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX jobs_created ON jobs(created_at, id);
      CREATE TABLE external_issues (
        repository_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        external_id TEXT NOT NULL,
        url TEXT NOT NULL,
        job_id TEXT NOT NULL REFERENCES jobs(id),
        PRIMARY KEY (repository_id, provider, external_id)
      );
      CREATE TABLE job_events (
        job_id TEXT NOT NULL REFERENCES jobs(id),
        sequence INTEGER NOT NULL,
        type TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (job_id, sequence)
      );
    `);
  },
};
