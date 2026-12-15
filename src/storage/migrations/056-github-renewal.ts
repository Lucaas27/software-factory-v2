import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 56,
  name: "github-renewal",
  up(db: DatabaseSync): void {
    // The sealed refresh token of the GitHub sign-in, and when the access token it renews runs out. One row at most:
    // there is one owner. Kept apart from stored_tokens so Settings never lists it.
    db.exec(`
      CREATE TABLE IF NOT EXISTS github_renewal (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sealed TEXT NOT NULL,
        access_expires_at INTEGER NOT NULL,
        refresh_expires_at INTEGER,
        updated_at INTEGER NOT NULL
      );
    `);
  },
};
