import { expect, test, vi } from "vitest";
import { PullRequestClient } from "../src/delivery/providers.ts";
import { screenshotSection } from "../src/delivery/screenshots.ts";

const repo = { provider: "github" as const, owner: "acme", name: "app" };
const files = [{ name: "after-home.png", bytes: Buffer.from("png") }];
const now = Date.parse("2026-12-20T12:00:00Z");
const blob = (path: string) => ({ path, mode: "100644", type: "blob", sha: `sha-${path}` });

/** A host holding these files on the screenshot branch, or no such branch at all. */
function host(paths: string[] | null) {
  const writes: { call: string; body: Record<string, unknown> }[] = [];
  const fetcher = vi.fn(async (url: URL | string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace("/repos/acme/app/git/", "");
    if (init?.method !== "GET") {
      writes.push({ call: `${init?.method} ${path}`, body: JSON.parse(String(init?.body)) });
      return Response.json({ sha: "new" }, { status: 201 });
    }
    if (!paths) return new Response("", { status: 404 });
    if (path.startsWith("ref/")) return Response.json({ object: { sha: "old-commit" } });
    if (path.startsWith("commits/")) return Response.json({ tree: { sha: "old-tree" } });
    return Response.json({ tree: paths.map(blob), truncated: false });
  }) as unknown as typeof fetch;
  return { writes, client: new PullRequestClient("t0ken", fetcher, []) };
}

test("screenshots go on their own branch as a single commit with no history", async () => {
  const { client, writes } = host(null);
  const published = await client.publishScreenshots(repo, "1a2b3c4d-1", files, now);

  expect(published).toEqual([
    {
      name: "after-home.png",
      url: "https://github.com/acme/app/blob/factory-screenshots/shots/2026-12-20/1a2b3c4d-1/after-home.png?raw=true",
    },
  ]);
  expect(writes.map((write) => write.call)).toEqual(["POST blobs", "POST trees", "POST commits", "POST refs"]);
  expect(writes[2].body).toMatchObject({ parents: [], message: expect.stringContaining("[skip ci]") });
});

test("screenshots older than 7 days are dropped when the branch is rewritten", async () => {
  const { client, writes } = host(["shots/2026-12-01/old-1/a.png", "shots/2026-12-19/new-1/b.png"]);
  await client.publishScreenshots(repo, "1a2b3c4d-1", files, now);
  const tree = writes.find((write) => write.call === "POST trees")!.body.tree as { path: string }[];

  expect(tree.map((entry) => entry.path).sort()).toEqual([
    "shots/2026-12-19/new-1/b.png",
    "shots/2026-12-20/1a2b3c4d-1/after-home.png",
  ]);
  expect(writes.at(-1)).toMatchObject({ call: "PATCH refs/heads/factory-screenshots", body: { force: true } });
});

test("a branch holding anything else is left untouched", async () => {
  const { client, writes } = host(["shots/2026-12-19/new-1/b.png", "README.md"]);

  await expect(client.publishScreenshots(repo, "1a2b3c4d-1", files, now)).rejects.toThrow(
    "factory-screenshots holds other files",
  );
  expect(writes).toEqual([]);
});

test("the pull request shows before shots first", () => {
  const section = screenshotSection([
    { name: "after-home.png", url: "https://x/after" },
    { name: "before-home.png", url: "https://x/before" },
  ]);

  expect(section.indexOf("https://x/before")).toBeLessThan(section.indexOf("https://x/after"));
  expect(section).toContain('<img src="https://x/before" width="300"');
});
