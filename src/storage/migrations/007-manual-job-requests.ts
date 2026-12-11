import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 7,
  name: "manual-job-requests",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE manual_job_requests (
        request_id TEXT PRIMARY KEY NOT NULL,
        payload TEXT NOT NULL,
        job_id TEXT NOT NULL REFERENCES jobs(id),
        job_snapshot TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX manual_job_requests_expiry ON manual_job_requests(expires_at);
    `);
  },
};
