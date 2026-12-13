import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 48,
  name: "connections",
  up(db: DatabaseSync): void {
    // Services jobs reach through the factory: the connection, which repositories have it on, and each use.
    db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        project_ref TEXT NOT NULL,
        sealed_token TEXT NOT NULL,
        hint TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS repository_connections (
        repository_id TEXT NOT NULL,
        connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
        PRIMARY KEY (repository_id, connection_id)
      );
      CREATE TABLE IF NOT EXISTS mcp_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        connection TEXT NOT NULL,
        tool TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ok', 'refused', 'failed')),
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mcp_calls_job ON mcp_calls (job_id, id);
    `);
  },
};
