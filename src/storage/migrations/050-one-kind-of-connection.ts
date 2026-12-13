import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 50,
  name: "one-kind-of-connection",
  up(db: DatabaseSync): void {
    // Every connection is now an address. The kind and project_ref columns are no longer read.
    db.exec(`
      UPDATE mcp_connections SET url = 'https://mcp.supabase.com/mcp?project_ref=' || project_ref
      WHERE url = '' AND project_ref <> ''
    `);
  },
};
