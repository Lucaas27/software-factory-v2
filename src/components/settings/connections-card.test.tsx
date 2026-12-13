import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ConnectionsCard } from "./connections-card";

it("warns about production data and takes the token in a password box, off until the list has loaded", () => {
  const html = renderToStaticMarkup(<ConnectionsCard />);

  expect(html).toContain("Connections");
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
