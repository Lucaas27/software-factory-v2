import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 3,
  name: "job-attempts",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE job_attempts (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id),
        generation INTEGER NOT NULL CHECK (generation > 0),
        worker_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (
          state IN ('claimed', 'working', 'waiting', 'verifying', 'ready', 'failed', 'interrupted')
        ),
        lease_expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (job_id, generation),
        UNIQUE (worker_id, request_id)
      );
      CREATE UNIQUE INDEX job_attempts_one_active ON job_attempts(job_id)
        WHERE state IN ('claimed', 'working', 'waiting', 'verifying');
      CREATE INDEX job_attempts_expiry ON job_attempts(lease_expires_at)
        WHERE state IN ('claimed', 'working', 'waiting', 'verifying');
    `);
  },
};
