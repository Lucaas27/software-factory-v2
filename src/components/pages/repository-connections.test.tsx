import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Repository } from "../../repositories/model";
import { ConnectionSwitches, choicesAfter, RepositoryConnections } from "./repository-connections";

const repository = { provider: "github", owner: "acme", name: "app" } as Repository;
const tools = [
  { name: "list_tables", description: "Lists the tables", readOnly: true },
  { name: "execute", description: "Runs anything", readOnly: false },
];
const show = (connections: Parameters<typeof ConnectionSwitches>[0]["connections"]) =>
  renderToStaticMarkup(<ConnectionSwitches connections={connections} busy={false} onChange={() => {}} />);

it("is closed until opened", () => {
  expect(renderToStaticMarkup(<RepositoryConnections repository={repository} />)).toContain("Connections");
});

it("shows one switch per tool, off until ticked, and warns about tools that may change things", () => {
  const html = show([{ id: "1", name: "supabase", tools, allowed: [] }]);

  expect(html.match(/role="switch"/g)).toHaveLength(2);
  expect(html.match(/aria-checked="false"/g)).toHaveLength(2);
  expect(html.match(/may change things/g)).toHaveLength(1);
  expect(html).toContain("Lists the tables");
  expect(html).toContain("Tick the reading tools");
});

it("says how many are on, and where to go when there is nothing to tick", () => {
  expect(show([{ id: "1", name: "supabase", tools, allowed: ["execute"] }])).toContain("1 of 2 on");
  expect(show([{ id: "1", name: "docs", tools: [], allowed: [] }])).toContain("Refresh its tools in Settings");
  expect(show([])).toContain("Add one in Settings");
});

it("saves only the connections with something ticked", () => {
  const connections = [
    { id: "1", name: "supabase", tools, allowed: ["execute"] },
    { id: "2", name: "docs", tools, allowed: [] },
    { id: "3", name: "other", tools, allowed: ["list_tables"] },
  ];

  expect(choicesAfter(connections, "3", [])).toEqual([{ connectionId: "1", tools: ["execute"] }]);
});
