import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { importRepositoryIssues } from "./api";
import { IssuePicker, selectAll } from "./import-issues";

afterEach(() => {
  vi.unstubAllGlobals();
});

const issue = (number: number, jobId: string | null = null) => ({ number, title: `Issue ${number}`, url: "", jobId });

it("selects every issue not imported yet, and clears them again", () => {
  const issues = [issue(1), issue(2, "job"), issue(3)];

  expect(selectAll(issues, true)).toEqual([1, 3]);
  expect(selectAll(issues, false)).toEqual([]);
  expect(
    renderToStaticMarkup(<IssuePicker issues={issues} chosen={[]} pending={false} onChange={() => {}} />),
  ).toContain("Select all (2)");
});

it("imports more issues than one request takes", async () => {
  const sent: number[][] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const { issues } = JSON.parse(init.body as string) as { issues: number[] };
      sent.push(issues);

      return Response.json({ imported: issues.map((number) => ({ issue: number, jobId: "x" })), skipped: [] });
    }),
  );
  const repository = { provider: "github", owner: "acme", name: "app" } as Parameters<typeof importRepositoryIssues>[0];
  const numbers = Array.from({ length: 45 }, (_, index) => index + 1);

  expect(await importRepositoryIssues(repository, { issues: numbers, provider: "claude", changeType: "feat" })).toEqual(
    { imported: 45, skipped: 0 },
  );
  expect(sent.map((batch) => batch.length)).toEqual([20, 20, 5]);
});
