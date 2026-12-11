import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 2,
  name: "auth-sessions",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE auth_sessions (
        token_hash TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('github', 'oidc')),
        subject TEXT NOT NULL,
        issuer TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        CHECK (
          (provider = 'github' AND issuer IS NULL) OR
          (provider = 'oidc' AND issuer IS NOT NULL)
        )
      );
      CREATE INDEX auth_sessions_expiry ON auth_sessions(expires_at);
    `);
  },
};
