import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { CallList } from "./job-calls";

it("shows nothing when the job made no call, and each call's connection, tool and result otherwise", () => {
  expect(renderToStaticMarkup(<CallList calls={[]} />)).toBe("");

  const html = renderToStaticMarkup(
    <CallList calls={[{ at: 0, connection: "supabase", tool: "list_tables", status: "refused" }]} />,
  );

  expect(html).toContain("Connection calls");
  expect(html).toContain("supabase");
  expect(html).toContain("list_tables");
  expect(html).toContain("refused");
});
