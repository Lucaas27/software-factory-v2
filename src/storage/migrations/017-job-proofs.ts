import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 17,
  name: "job-proofs",
  up(db: DatabaseSync): void {
    // Proof that a change works: screenshots and text the agent saved, uploaded by the worker.
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_proofs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id),
        generation INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('image', 'text')),
        type TEXT NOT NULL,
        size INTEGER NOT NULL,
        content BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (job_id, generation, name)
      );
      CREATE INDEX IF NOT EXISTS job_proofs_job ON job_proofs (job_id, created_at);
    `);
  },
};
