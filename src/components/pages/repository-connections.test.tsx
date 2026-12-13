import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Repository } from "../../repositories/model";
import { ConnectionSwitches, RepositoryConnections } from "./repository-connections";

const repository = { provider: "github", owner: "acme", name: "app" } as Repository;

it("is closed until opened", () => {
  expect(renderToStaticMarkup(<RepositoryConnections repository={repository} />)).toContain("Connections");
});

it("shows one switch per connection, and where to add one when there is none", () => {
  const html = renderToStaticMarkup(
    <ConnectionSwitches connections={[{ id: "1", name: "supabase", on: false }]} busy={false} onChange={() => {}} />,
  );

  expect(html).toContain('role="switch"');
  expect(html).toContain('aria-checked="false"');
  expect(html).toContain("supabase");
  expect(renderToStaticMarkup(<ConnectionSwitches connections={[]} busy={false} onChange={() => {}} />)).toContain(
    "Add one in Settings",
  );
});
