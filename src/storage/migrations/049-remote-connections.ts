import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

// What stage 2 let through, so a connection made then keeps working as it did. Frozen here: a migration never changes.
const earlierTools = [
  "list_tables",
  "list_extensions",
  "list_migrations",
  "execute_sql",
  "query_logs",
  "get_advisors",
  "get_project_url",
  "get_publishable_keys",
  "generate_typescript_types",
  "list_edge_functions",
  "get_edge_function",
  "search_docs",
];

export const migration: Migration = {
  version: 49,
  name: "remote-connections",
  up(db: DatabaseSync): void {
    const has = (table: string, column: string) =>
      db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = '${column}'`).get() !== undefined;

    if (has("mcp_connections", "kind")) {
      return;
    }

    // A connection becomes any server's address. A Supabase one still has its project and an empty url.
    db.exec(`
      ALTER TABLE mcp_connections ADD COLUMN kind TEXT NOT NULL DEFAULT 'supabase';
      ALTER TABLE mcp_connections ADD COLUMN url TEXT NOT NULL DEFAULT '';
      ALTER TABLE mcp_connections ADD COLUMN allow_changes INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE mcp_connections ADD COLUMN tools TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE repository_connections ADD COLUMN tools TEXT NOT NULL DEFAULT '[]';
    `);
    db.prepare("UPDATE mcp_connections SET tools = ?").run(
      JSON.stringify(earlierTools.map((name) => ({ name, description: "", readOnly: true }))),
    );
    db.prepare("UPDATE repository_connections SET tools = ?").run(JSON.stringify(earlierTools));
  },
};
