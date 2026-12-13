import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 51,
  name: "browser-sign-in",
  up(db: DatabaseSync): void {
    // What browser sign-in keeps for a connection, and the sign-ins started and not yet come back.
    db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_oauth (
        connection_id TEXT PRIMARY KEY REFERENCES mcp_connections(id) ON DELETE CASCADE,
        client TEXT NOT NULL,
        sealed_secret TEXT NOT NULL,
        sealed_access TEXT NOT NULL DEFAULT '',
        sealed_refresh TEXT NOT NULL DEFAULT '',
        expires_at INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 0,
        needs_sign_in INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS mcp_sign_ins (
        state TEXT PRIMARY KEY,
        binding TEXT NOT NULL,
        connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
        sealed_verifier TEXT NOT NULL,
        client TEXT NOT NULL,
        sealed_secret TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
  },
};
