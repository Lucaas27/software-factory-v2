// The one kind of connection there is so far. The factory builds the address itself, so a project reference is all a
// person can put into it, and only these tools are passed on. Both keep the connection to reading.
import { z } from "zod";

export const projectRef = z
  .string()
  .trim()
  .regex(/^[a-z0-9]{16,40}$/, "A project reference is 20 lowercase letters and numbers");

export const supabaseTools: ReadonlySet<string> = new Set([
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
]);

export function supabaseUrl(ref: string, allowChanges = false): string {
  const readOnly = allowChanges ? "" : "&read_only=true";

  return `https://mcp.supabase.com/mcp?project_ref=${projectRef.parse(ref)}${readOnly}`;
}
