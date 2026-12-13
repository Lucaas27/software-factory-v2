import { UpstreamError } from "./mcp.ts";

// Every server is set up the same way, by its address. Supabase is the one the factory knows something about: its
// server can be asked to stay read-only, so the factory asks that until the person allows changes.

// What a job may use while the server is read-only, whatever else is ticked: read_only may not stop a tool that does
// not run SQL.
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

export function isSupabase(address: string): boolean {
  return URL.canParse(address) && new URL(address).hostname.replace(/\.+$/, "") === "mcp.supabase.com";
}

/** Why a Supabase address cannot be used, or null. Without one project a token may reach all of the account's. */
export function supabaseProblem(address: string): string | null {
  if (!isSupabase(address)) {
    return null;
  }

  const refs = new URL(address).searchParams.getAll("project_ref");

  return refs.length === 1 && /^[a-z0-9]{16,40}$/.test(refs[0]!)
    ? null
    : "End the address with ?project_ref= and your project reference, 20 lowercase letters and numbers";
}

/** The address as it is kept and shown: without a read_only of the person's own, which the factory would override. */
export function storedAddress(address: string): string {
  if (!isSupabase(address) || !new URL(address).searchParams.has("read_only")) {
    return address;
  }

  const url = new URL(address);
  url.searchParams.delete("read_only");

  return url.href;
}

/** The address to call: the factory decides whether it asks for read-only, not what was typed. */
export function addressToCall(address: string, allowChanges: boolean): string {
  if (!isSupabase(address)) {
    return address;
  }

  // Checked again here: an address saved before one project was asked for would reach all of the account's.
  const problem = supabaseProblem(address);

  if (problem) {
    throw new UpstreamError(problem);
  }

  const url = new URL(address);

  if (allowChanges) {
    url.searchParams.delete("read_only");
  } else {
    url.searchParams.set("read_only", "true");
  }

  return url.href;
}
