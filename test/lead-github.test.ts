import { expect, test } from "vitest";
import { PullRequestClient } from "../src/delivery/providers.ts";

const target = { provider: "github" as const, owner: "acme", name: "shop" };
const sha = "a".repeat(40);

/** A client for a GitHub that answers these paths, and the requests it got. */
function github(answers: Record<string, unknown>) {
  const requests: string[] = [];
  const fetcher = (async (url: URL, init: RequestInit) => {
    const path = `${url.pathname}${url.search}`.replace("/repos/acme/shop/", "");
    requests.push(`${init.method} ${path}${init.body ? ` ${init.body}` : ""}`);

    return path in answers ? Response.json(answers[path]) : new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;

  return { client: new PullRequestClient("token", fetcher, []), requests };
}

const withChecks = (runs: object[], statuses: object[] = [], state = "pending") =>
  github({
    [`commits/${sha}/check-runs?per_page=100`]: { total_count: runs.length, check_runs: runs },
    [`commits/${sha}/status`]: { state, total_count: statuses.length, statuses },
  }).client.checks(target, sha);

test("checks read as running, passed, failed or none", async () => {
  const passed = { status: "completed", conclusion: "success", name: "test" };
  expect(await withChecks([])).toEqual({ state: "none", failed: [] });
  expect(await withChecks([passed, { status: "in_progress", conclusion: null, name: "e2e" }])).toMatchObject({
    state: "running",
  });
  expect(await withChecks([passed])).toEqual({ state: "passed", failed: [] });
  expect(
    await withChecks([
      passed,
      { status: "completed", conclusion: "failure", name: "e2e", output: { title: "2 failed", summary: null } },
    ]),
  ).toEqual({ state: "failed", failed: [{ name: "e2e", summary: "failure: 2 failed" }] });
  expect(await withChecks([], [{ state: "error", context: "ci/deploy", description: "No space" }], "failure")).toEqual({
    state: "failed",
    failed: [{ name: "ci/deploy", summary: "No space" }],
  });
  expect(await withChecks([{ status: "completed", conclusion: "odd" }])).toMatchObject({
    state: "failed",
    unclear: true,
  });
});

test("changed files are read page by page, and a diff GitHub leaves out is null", async () => {
  const many = Array.from({ length: 50 }, (_, index) => ({ filename: `a${index}.ts`, changes: 1, patch: "+a" }));
  const { client } = github({
    "pulls/7/files?per_page=50&page=1": many,
    "pulls/7/files?per_page=50&page=2": [
      { filename: "big.sql", changes: 9000 },
      { filename: "moved.ts", changes: 0, status: "renamed", previous_filename: "old.ts", sha: "abc" },
      { filename: "db/2.sql", changes: 0, status: "modified", sha: "def" },
    ],
  });
  const { files, changedLines } = await client.changedFiles(target, 7);
  expect(files).toHaveLength(53);
  expect(files!.slice(50)).toEqual([
    { path: "big.sql", patch: null },
    { path: "moved.ts", patch: "", previousPath: "old.ts", sha: "abc" },
    { path: "db/2.sql", patch: null, sha: "def" },
  ]);
  expect(changedLines).toBe(9050);
});

test("more than 300 changed files are not read", async () => {
  const page = Array.from({ length: 50 }, (_, index) => ({ filename: `a${index}.ts`, changes: 1, patch: "+a" }));
  const { client } = github(
    Object.fromEntries(Array.from({ length: 9 }, (_, at) => [`pulls/7/files?per_page=50&page=${at + 1}`, page])),
  );
  expect((await client.changedFiles(target, 7)).files).toBeNull();
});

test("the secrets of a branch's workflows are found, and a repository without workflows has none", async () => {
  const content = Buffer.from("a: {{ secrets.SHOP_KEY }}\nb: {{ secrets['OTHER_KEY'] }}").toString("base64");
  const { client } = github({
    "contents/.github/workflows?ref=main": [
      { type: "file", path: ".github/workflows/ci.yml" },
      { type: "file", path: ".github/workflows/README.md" },
    ],
    "contents/.github/workflows/ci.yml?ref=main": { encoding: "base64", content },
  });
  expect([...(await client.workflowSecrets(target, "main"))]).toEqual(["SHOP_KEY", "OTHER_KEY"]);
  expect((await github({}).client.workflowSecrets(target, "main")).size).toBe(0);
});

test("closing a pull request says why and keeps its branch", async () => {
  const { client, requests } = github({ "issues/7/comments": {}, "pulls/7": {} });
  await client.close(target, 7, "Replaced by #8 and #9.");
  expect(requests).toEqual([
    'POST issues/7/comments {"body":"Replaced by #8 and #9."}',
    'PATCH pulls/7 {"state":"closed"}',
  ]);
});

test("a look at a pull request says whether it is open, its commit and whether it conflicts", async () => {
  const pull = { state: "open", merged: false, mergeable_state: "dirty", head: { sha } };
  expect(await github({ "pulls/7": pull }).client.look(target, 7)).toEqual({
    state: "open",
    headSha: sha,
    conflicting: true,
  });
});

const now = Date.parse("2026-12-17T06:00:00Z");
const run = (over: object) => ({
  id: 5,
  status: "completed",
  conclusion: "failure",
  run_attempt: 1,
  run_started_at: "2026-12-17T05:50:00Z",
  ...over,
});
const runsOf = (...workflowRuns: object[]) =>
  github({
    [`actions/runs?head_sha=${sha}&per_page=50`]: { workflow_runs: workflowRuns },
    "actions/runs/5/rerun-failed-jobs": {},
  });

test.each([
  ["failed on its first try is started again", [run({})], true, true],
  ["failed twice is left alone", [run({ run_attempt: 2 })], false, false],
  [
    "is on its second try is waited for",
    [run({ run_attempt: 2, status: "in_progress", conclusion: null })],
    true,
    false,
  ],
  [
    "has been on its second try for over an hour is not waited for",
    [run({ run_attempt: 2, status: "queued", conclusion: null, run_started_at: "2026-12-17T04:00:00Z" })],
    false,
    false,
  ],
  ["is on its first try is nothing to do with this", [run({ status: "in_progress", conclusion: null })], false, false],
  ["passed is left alone", [run({ conclusion: "success" })], false, false],
  ["was cancelled by a person is left alone", [run({ conclusion: "cancelled" })], false, false],
] as const)("a workflow that %s", async (_name, workflowRuns, wait, posts) => {
  const { client, requests } = runsOf(...workflowRuns);
  expect(await client.retryFailedChecks(target, sha, now)).toBe(wait);
  expect(requests.filter((request) => request.startsWith("POST"))).toEqual(
    posts ? ["POST actions/runs/5/rerun-failed-jobs"] : [],
  );
});
