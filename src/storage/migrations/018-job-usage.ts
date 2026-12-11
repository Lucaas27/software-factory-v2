import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 18,
  name: "job-usage",
  up(db: DatabaseSync): void {
    // What each agent run used, as the agent's own CLI reported it. Cost is empty when it reports none.
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_usage (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id),
        generation INTEGER NOT NULL,
        provider TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        cost_usd REAL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS job_usage_created ON job_usage (created_at);
      CREATE INDEX IF NOT EXISTS job_usage_job ON job_usage (job_id);
    `);
  },
};
