import { expect, test } from "vitest";
import { BranchExistsError, CommitError, commitFiles } from "../src/scm/github-commit.ts";

type Call = { method: string; url: string; authorization: string | null; body: unknown };

const token = "ghs_secret-token-123";
const api = "https://api.github.com/repos/acme/side-quest";

/** A fake GitHub that answers the Git data API and records every call. */
function fakeGitHub(
  options: { refStatus?: number; readStatus?: number; offline?: boolean; treeBody?: () => Response } = {},
) {
  const calls: Call[] = [];
  let blobs = 0;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      url,
      authorization: headers.get("authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    if (options.offline) throw new TypeError("fetch failed");
    if (method === "GET" && url.includes("/git/ref/heads/")) {
      if (options.readStatus) return new Response(`bad ${token}`, { status: options.readStatus });
      return Response.json({ object: { sha: "commit-0" } });
    }
    if (method === "GET" && url.endsWith("/git/commits/commit-0")) return Response.json({ tree: { sha: "tree-0" } });
    if (method === "POST" && url.endsWith("/git/blobs"))
      return Response.json({ sha: `blob-${++blobs}` }, { status: 201 });
    if (method === "POST" && url.endsWith("/git/trees"))
      return options.treeBody?.() ?? Response.json({ sha: "tree-1" }, { status: 201 });
    if (method === "POST" && url.endsWith("/git/commits")) return Response.json({ sha: "commit-1" }, { status: 201 });
    if ((method === "PATCH" && url.includes("/git/refs/heads/")) || (method === "POST" && url.endsWith("/git/refs"))) {
      if (options.refStatus) return new Response(`refused ${token}`, { status: options.refStatus });
      return Response.json({ object: { sha: "commit-1" } }, { status: method === "POST" ? 201 : 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { calls, fetcher };
}

const files = [
  { path: "design/index.html", bytes: new TextEncoder().encode("<h1>Hi</h1>") },
  { path: "design/style.css", bytes: new Uint8Array([0, 255, 10]) },
];

test("moves a branch forward with one blob per file, a tree, a commit and a ref update", async () => {
  const github = fakeGitHub();

  const result = await commitFiles(
    { owner: "acme", name: "side-quest", branch: "main", files, message: "docs: add the design" },
    token,
    github.fetcher,
  );

  expect(result).toEqual({ sha: "commit-1" });
  expect(github.calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
    { method: "GET", url: `${api}/git/ref/heads/main`, body: undefined },
    { method: "GET", url: `${api}/git/commits/commit-0`, body: undefined },
    { method: "POST", url: `${api}/git/blobs`, body: { content: "PGgxPkhpPC9oMT4=", encoding: "base64" } },
    { method: "POST", url: `${api}/git/blobs`, body: { content: "AP8K", encoding: "base64" } },
    {
      method: "POST",
      url: `${api}/git/trees`,
      body: {
        base_tree: "tree-0",
        tree: [
          { path: "design/index.html", mode: "100644", type: "blob", sha: "blob-1" },
          { path: "design/style.css", mode: "100644", type: "blob", sha: "blob-2" },
        ],
      },
    },
    {
      method: "POST",
      url: `${api}/git/commits`,
      body: { message: "docs: add the design", tree: "tree-1", parents: ["commit-0"] },
    },
    { method: "PATCH", url: `${api}/git/refs/heads/main`, body: { sha: "commit-1", force: false } },
  ]);
  expect(github.calls.every((call) => call.authorization === `Bearer ${token}`)).toBe(true);
  expect(JSON.stringify(github.calls.map((call) => [call.url, call.body]))).not.toContain(token);
});

test("creates a new branch from the base for a pull request", async () => {
  const github = fakeGitHub();

  await commitFiles(
    { owner: "acme", name: "side-quest", branch: "design/v2 pack", base: "main", files, message: "docs: design" },
    token,
    github.fetcher,
  );

  expect(github.calls[0]).toMatchObject({ method: "GET", url: `${api}/git/ref/heads/main` });
  expect(github.calls.at(-1)).toMatchObject({
    method: "POST",
    url: `${api}/git/refs`,
    body: { ref: "refs/heads/design/v2 pack", sha: "commit-1" },
  });
  expect(github.calls.find((call) => call.url.endsWith("/git/commits"))?.body).toMatchObject({
    parents: ["commit-0"],
  });
});

test("encodes the owner, name and each branch segment in addresses", async () => {
  const github = fakeGitHub();

  await commitFiles({ owner: "a b", name: "x?y", branch: "feat/de#sign", files, message: "m" }, token, github.fetcher);

  expect(github.calls[0]!.url).toBe("https://api.github.com/repos/a%20b/x%3Fy/git/ref/heads/feat/de%23sign");
  expect(github.calls.at(-1)!.url).toBe("https://api.github.com/repos/a%20b/x%3Fy/git/refs/heads/feat/de%23sign");
});

test.each([409, 422])("a %i on the branch is a commit error without the token", async (status) => {
  for (const base of [undefined, "main"]) {
    const github = fakeGitHub({ refStatus: status });
    const error = await commitFiles(
      { owner: "acme", name: "side-quest", branch: "design", base, files, message: "m" },
      token,
      github.fetcher,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CommitError);
    expect((error as Error).message).not.toContain(token);
    expect((error as Error).message).not.toContain("refused");
  }
});

test("other failures are plain-word commit errors that never carry the token", async () => {
  for (const options of [{ offline: true }, { readStatus: 401 }, { readStatus: 404 }, { readStatus: 500 }]) {
    const github = fakeGitHub(options);
    const error = await commitFiles(
      { owner: "acme", name: "side-quest", branch: "main", files, message: "m" },
      token,
      github.fetcher,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CommitError);
    expect((error as Error).message).not.toContain(token);
  }
});

test.each(["", "/etc/passwd", "design/../secrets", "..", "design//index.html", "design/./a.html", "C:\\x", "a\\b"])(
  "refuses the path %j before calling GitHub",
  async (path) => {
    const github = fakeGitHub();

    await expect(
      commitFiles(
        { owner: "acme", name: "side-quest", branch: "main", files: [{ path, bytes: new Uint8Array() }], message: "m" },
        token,
        github.fetcher,
      ),
    ).rejects.toBeInstanceOf(CommitError);
    expect(github.calls).toEqual([]);
  },
);

test("refuses an empty set of files before calling GitHub", async () => {
  const github = fakeGitHub();

  await expect(
    commitFiles({ owner: "acme", name: "side-quest", branch: "main", files: [], message: "m" }, token, github.fetcher),
  ).rejects.toBeInstanceOf(CommitError);
  expect(github.calls).toEqual([]);
});

test("an existing branch for a pull request is told apart, so a retry can carry on", async () => {
  const github = fakeGitHub({ refStatus: 422 });
  const error = await commitFiles(
    { owner: "acme", name: "side-quest", branch: "design", base: "main", files, message: "m" },
    token,
    github.fetcher,
  ).catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(BranchExistsError);
  expect(error).toBeInstanceOf(CommitError);
});

test.each([
  ["not JSON", () => new Response(`<html>${token}</html>`, { status: 201 })],
  ["the wrong shape", () => Response.json({ tree: token }, { status: 201 })],
])("a success answer that is %s is a plain-word commit error without its body", async (_name, treeBody) => {
  const github = fakeGitHub({ treeBody });
  const error = await commitFiles(
    { owner: "acme", name: "side-quest", branch: "main", files, message: "m" },
    token,
    github.fetcher,
  ).catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(CommitError);
  expect((error as Error).message).toBe("GitHub sent an answer that could not be read. Try again.");
});

test("refuses the same path twice before calling GitHub", async () => {
  const github = fakeGitHub();

  await expect(
    commitFiles(
      { owner: "acme", name: "side-quest", branch: "main", files: [files[0]!, files[0]!], message: "m" },
      token,
      github.fetcher,
    ),
  ).rejects.toThrow("design/index.html is listed twice.");
  expect(github.calls).toEqual([]);
});
