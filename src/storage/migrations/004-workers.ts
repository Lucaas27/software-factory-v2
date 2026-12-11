import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 4,
  name: "workers",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE workers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        providers TEXT NOT NULL,
        credential_hash TEXT UNIQUE,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE worker_enrollments (
        token_hash TEXT PRIMARY KEY,
        worker_id TEXT NOT NULL UNIQUE REFERENCES workers(id),
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX worker_enrollments_expiry ON worker_enrollments(expires_at);
    `);
  },
};
