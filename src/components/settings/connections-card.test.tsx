import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Connection } from "../../storage/connections";
import { ConnectionRow, ConnectionsCard } from "./connections-card";

const connection: Connection = {
  id: "1",
  name: "supabase",
  kind: "supabase",
  url: "https://mcp.supabase.com/mcp?project_ref=abc&read_only=true",
  projectRef: "abc",
  auth: "token",
  allowChanges: false,
  tools: [{ name: "list_tables", description: "", readOnly: true }],
  hint: "alue",
  createdAt: 1,
};
const row = (item: Connection) => renderToStaticMarkup(<ConnectionRow item={item} busy={false} run={() => {}} />);

it("warns about what a job can do with it and takes the token in a password box", () => {
  const html = renderToStaticMarkup(<ConnectionsCard />);

  expect(html).toContain("Use a development project, not production: a job can read any row in it.");
  expect(html).toContain('type="password"');
  expect(html.match(/<input[^>]*disabled/g)).toHaveLength(3);
});

it("gives the browser patterns it can use: it reads them with the v flag and ignores a broken one", () => {
  const html = renderToStaticMarkup(<ConnectionsCard />);
  const patterns = [...html.matchAll(/pattern="([^"]*)"/g)].map((match) => match[1]!);

  expect(patterns).toHaveLength(2);
  for (const pattern of patterns) {
    expect(() => new RegExp(pattern, "v"), pattern).not.toThrow();
  }
});

it("shows a project with its tool count and whether changes are allowed", () => {
  const html = row(connection);

  expect(html).toContain("project abc, token ends in alue, 1 tool");
  expect(html).toContain("Refresh tools");
  expect(html).toContain('aria-label="Allow changes through supabase"');
  expect(html).toContain('aria-checked="false"');
});

it("shows any other server by its address, with no switch for changes", () => {
  const html = row({ ...connection, kind: "custom", url: "https://a.example/mcp", auth: "none", tools: [] });

  expect(html).toContain("https://a.example/mcp, no token, 0 tools");
  expect(html).not.toContain('role="switch"');
});
