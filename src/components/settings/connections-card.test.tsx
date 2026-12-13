import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Connection } from "../../storage/connections";
import { ConnectionRow, ConnectionsCard, differentSites, signInOutcome } from "./connections-card";

const connection: Connection = {
  id: "1",
  name: "supabase",
  url: "https://mcp.supabase.com/mcp?project_ref=abc",
  supabase: true,
  auth: "token",
  allowChanges: false,
  signInNeeded: false,
  tools: [{ name: "list_tables", description: "", readOnly: true }],
  hint: "alue",
  createdAt: 1,
};
const row = (item: Connection) => renderToStaticMarkup(<ConnectionRow item={item} busy={false} run={() => {}} />);

it("warns about what a job can do with it and takes the token in a password box", () => {
  const html = renderToStaticMarkup(<ConnectionsCard />);

  expect(html).toContain("use a development project, not production");
  expect(html).toContain('type="password"');
  expect(html.match(/<input[^>]*disabled/g)).toHaveLength(3);
});

it("gives the browser patterns it can use: it reads them with the v flag and ignores a broken one", () => {
  const html = renderToStaticMarkup(<ConnectionsCard />);
  const patterns = [...html.matchAll(/pattern="([^"]*)"/g)].map((match) => match[1]!);

  expect(patterns).toHaveLength(1);
  for (const pattern of patterns) {
    expect(() => new RegExp(pattern, "v"), pattern).not.toThrow();
  }
});

it("shows a project with its tool count and whether changes are allowed", () => {
  const html = row(connection);

  expect(html).toContain("https://mcp.supabase.com/mcp?project_ref=abc, token ends in alue, 1 tool");
  expect(html).toContain("Refresh tools");
  expect(html).toContain('aria-label="Allow changes through supabase"');
  expect(html).toContain('aria-checked="false"');
});

it("shows any other server by its address, with no switch for changes", () => {
  const html = row({ ...connection, supabase: false, url: "https://a.example/mcp", auth: "none", tools: [] });

  expect(html).toContain("https://a.example/mcp, no token, 0 tools");
  expect(html).not.toContain('role="switch"');
});

it("sets up every server the same way, with shortcuts that fill the address in", () => {
  const html = renderToStaticMarkup(<ConnectionsCard />);

  expect(html.match(/<input/g)).toHaveLength(3);
  expect(html).not.toContain("<select");
  expect(html).toContain(">Supabase</button>");
  expect(html).toContain(">Cloudflare</button>");
});

it("offers browser sign-in on every server, and says when it has to be made again", () => {
  expect(row(connection)).toContain(">Sign in</button>");
  const signedIn = row({ ...connection, auth: "oauth", hint: "" });

  expect(signedIn).toContain("signed in by browser");
  expect(signedIn).toContain(">Sign in again</button>");
  expect(row({ ...connection, auth: "oauth", signInNeeded: true })).toContain("The service ended the sign-in");
});

it("says how a sign-in ended when the service sends the person back, and nothing otherwise", () => {
  expect(signInOutcome("?signin=done")).toEqual({ text: "Signed in.", error: false });
  expect(signInOutcome("?signin=failed")?.error).toBe(true);
  expect(signInOutcome("?signin=unlisted")?.text).toContain("Refresh tools");
  expect(signInOutcome("?signin=<script>")).toBeNull();
  expect(signInOutcome("")).toBeNull();
});

it("warns when the sign-in page belongs to another site than the server", () => {
  expect(differentSites("api.supabase.com", "mcp.supabase.com")).toBe(false);
  expect(differentSites("mcp.linear.app", "mcp.linear.app")).toBe(false);
  expect(differentSites("api.supabase.com", "mcp.evil.com")).toBe(true);
  expect(differentSites("login.one.co.uk", "mcp.two.co.uk")).toBe(true);
  expect(differentSites("login.one.com.au", "mcp.two.com.au")).toBe(true);
});

it("knows short names are not country suffixes, and that some suffixes are shared by strangers", () => {
  expect(differentSites("account.box.com", "mcp.box.com")).toBe(false);
  expect(differentSites("auth.x.ai", "mcp.x.ai")).toBe(false);
  expect(differentSites("box.com", "mcp.box.com")).toBe(false);
  expect(differentSites("a.vercel.app", "b.vercel.app")).toBe(true);
  expect(differentSites("evil.github.io", "good.github.io")).toBe(true);
});
