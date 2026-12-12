import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { installAskpass } from "../src/delivery/commit-hook.ts";
import { PullRequestClient } from "../src/delivery/providers.ts";
import { deliverWork } from "../src/delivery/publish.ts";
import { runGit } from "../src/workspaces/local.ts";

const token = "secret-token-value";
const sha = "c".repeat(40);
const target = { provider: "github" as const, owner: "acme", name: "app" };
const pull = { number: 7, headSha: sha, title: "feat: Add login" };
const fast = {
  pollMs: 1,
  waitMs: 5,
  sleep: async () => {},
  now: (() => {
    let time = 0;
    return () => time++;
  })(),
};

type State = {
  pull?: Record<string, unknown>;
  runs?: { status: string; conclusion: string | null }[];
  status?: { state: string; total_count: number };
  mergeStatus?: number;
};

function github(state: State) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
    const path = url.pathname + url.search;
    const method = init.method ?? "GET";
    calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : undefined });

    if (path.endsWith("/merge")) {
      return Response.json({ merged: true }, { status: state.mergeStatus ?? 200 });
    }

    if (path.includes("/check-runs")) {
      const runs = state.runs ?? [{ status: "completed", conclusion: "success" }];
      return Response.json({ total_count: runs.length, check_runs: runs });
    }

    if (path.endsWith("/status")) {
      return Response.json(state.status ?? { state: "pending", total_count: 0 });
    }

    return Response.json({
      state: "open",
      draft: false,
      mergeable_state: "clean",
      head: { sha },
      ...state.pull,
    });
  }) as unknown as typeof fetch;

  return { fetcher, calls, client: new PullRequestClient(token, fetcher) };
}

test("merges with a squash, naming the exact head commit, once checks pass", async () => {
  const { client, calls } = github({});

  await expect(client.mergeWhenChecksPass(target, pull, fast)).resolves.toEqual({ merged: true });
  const merge = calls.find((call) => call.path.endsWith("/merge"))!;
  expect(merge.method).toBe("PUT");
  expect(merge.body).toEqual({ sha, merge_method: "squash", commit_title: "feat: Add login" });
});

test.each([
  ["a check failed", { runs: [{ status: "completed", conclusion: "failure" }] }, "A check failed"],
  ["a legacy status failed", { status: { state: "failure", total_count: 1 } }, "A check failed"],
  [
    "a check was skipped by cancellation",
    { runs: [{ status: "completed", conclusion: "cancelled" }] },
    "A check failed",
  ],
  ["a review is required", { pull: { mergeable_state: "blocked" } }, "branch rule"],
  ["there are conflicts", { pull: { mergeable_state: "dirty" } }, "not ready to merge (dirty)"],
  ["the branch moved", { pull: { head: { sha: "d".repeat(40) } } }, "branch changed"],
  ["it is a draft", { pull: { draft: true } }, "closed or still a draft"],
] as const)("does not merge when %s", async (_name, state, reason) => {
  const { client, calls } = github(state as State);
  const outcome = await client.mergeWhenChecksPass(target, pull, fast);

  expect(outcome).toMatchObject({ merged: false });
  expect((outcome as { reason: string }).reason).toContain(reason);
  expect(calls.some((call) => call.method === "PUT")).toBe(false);
});

test("never merges when no check ever reports, or checks stay pending", async () => {
  const none = github({ runs: [] });
  const noneOutcome = await none.client.mergeWhenChecksPass(target, pull, fast);
  expect((noneOutcome as { reason: string }).reason).toContain("No checks have reported");

  const running = github({ runs: [{ status: "in_progress", conclusion: null }] });
  const runningOutcome = await running.client.mergeWhenChecksPass(target, pull, fast);
  expect((runningOutcome as { reason: string }).reason).toContain("still running");
  expect([...none.calls, ...running.calls].some((call) => call.method === "PUT")).toBe(false);
});

test("waits while checks run and merges when they finish", async () => {
  let polls = 0;
  const calls: string[] = [];
  const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
    const path = url.pathname;
    calls.push(`${init.method ?? "GET"} ${path}`);
    if (path.endsWith("/merge")) return Response.json({});
    if (path.includes("/check-runs")) {
      polls++;
      const done = polls > 2;
      return Response.json({
        total_count: 1,
        check_runs: [{ status: done ? "completed" : "queued", conclusion: done ? "success" : null }],
      });
    }
    if (path.endsWith("/status")) return Response.json({ state: "pending", total_count: 0 });
    return Response.json({ state: "open", draft: false, mergeable_state: "clean", head: { sha } });
  }) as unknown as typeof fetch;
  let time = 0;
  const outcome = await new PullRequestClient(token, fetcher).mergeWhenChecksPass(target, pull, {
    pollMs: 10,
    waitMs: 1_000,
    sleep: async () => {
      time += 10;
    },
    now: () => time,
  });

  expect(outcome).toEqual({ merged: true });
  expect(polls).toBe(3);
});

test("GitHub lags a moment behind the last check: a branch that reads unstable is looked at again", async () => {
  let reads = 0;
  const fetcher = vi.fn(async (url: URL) => {
    const path = url.pathname;
    if (path.endsWith("/merge")) return Response.json({});
    if (path.includes("/check-runs"))
      return Response.json({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] });
    if (path.endsWith("/status")) return Response.json({ state: "pending", total_count: 0 });
    reads++;
    return Response.json({
      state: "open",
      draft: false,
      mergeable_state: reads < 3 ? "unstable" : "clean",
      head: { sha },
    });
  }) as unknown as typeof fetch;
  let time = 0;
  const outcome = await new PullRequestClient(token, fetcher).mergeWhenChecksPass(target, pull, {
    pollMs: 10,
    waitMs: 1_000,
    sleep: async () => {
      time += 10;
    },
    now: () => time,
  });

  expect(outcome).toEqual({ merged: true });
  expect(reads).toBe(3);
});

test("a branch that stays unstable is not merged, and says so", async () => {
  const { client, calls } = github({ pull: { mergeable_state: "unstable" } });
  const outcome = await client.mergeWhenChecksPass(target, pull, {
    pollMs: 10,
    waitMs: 100_000,
    sleep: async () => {},
    now: () => 0,
  });

  expect((outcome as { reason: string }).reason).toContain("(unstable)");
  expect(calls.some((call) => call.method === "PUT")).toBe(false);
});

test("a refused merge (the branch moved at the last moment) is reported, not thrown", async () => {
  const { client } = github({ mergeStatus: 409 });
  const outcome = await client.mergeWhenChecksPass(target, pull, fast);

  expect(outcome).toMatchObject({ merged: false });
  expect((outcome as { reason: string }).reason).toContain("refused the merge");
});

test("Bitbucket is never merged", async () => {
  const outcome = await new PullRequestClient(token, vi.fn() as unknown as typeof fetch).mergeWhenChecksPass(
    { provider: "bitbucket", owner: "a", name: "b" },
    pull,
    fast,
  );

  expect(outcome).toMatchObject({ merged: false });
});

function repo() {
  const root = mkdtempSync(join(tmpdir(), "factory-merge-"));
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    PATH: process.env.PATH ?? "",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.com");
  writeFileSync(join(root, "a.txt"), "a");
  git("add", "-A");
  git("commit", "-q", "-m", "chore: start");
  const commit = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", "feat/add-login-12345678");
  writeFileSync(join(root, "b.txt"), "work");

  return { root, git, workspace: { path: root, branch: "feat/add-login-12345678", commit } };
}

test("delivery in auto_merge mode opens the pull request, then merges it", async () => {
  const { root, git: plain, workspace } = repo();
  const askpass = await installAskpass(join(root, ".hooks"));
  const git: typeof runGit = async (cwd, args, options) => (args[0] === "push" ? "" : runGit(cwd, args, options));
  const requests: string[] = [];
  const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
    const path = url.pathname;
    const head = plain("rev-parse", "HEAD");
    requests.push(`${init.method ?? "GET"} ${path}`);
    if (path.endsWith("/pulls") && init.method === "POST") {
      return Response.json(
        { number: 3, html_url: "https://github.com/acme/app/pull/3", head: { sha: head } },
        { status: 201 },
      );
    }
    if (path.endsWith("/merge")) return Response.json({});
    if (path.includes("/check-runs"))
      return Response.json({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] });
    if (path.endsWith("/status")) return Response.json({ state: "success", total_count: 0 });
    return Response.json({ state: "open", draft: false, mergeable_state: "clean", head: { sha: head } });
  }) as unknown as typeof fetch;
  const request = {
    job: { id: randomUUID(), title: "Add login", description: "", changeType: "feat" as const },
    generation: 1,
    workspace,
    target: { ...target, defaultBranch: "main" },
    token,
    askpass,
    git,
    fetcher,
    merge: fast,
  };

  const merged = await deliverWork({ ...request, mode: "auto_merge" });

  expect(merged).toMatchObject({ status: "merged", pullRequestNumber: 3 });
  expect(requests).toContain("PUT /repos/acme/app/pulls/3/merge");
  expect(JSON.stringify(merged)).not.toContain(token);

  requests.length = 0;
  const opened = await deliverWork({ ...request, mode: "open_pr" });
  expect(opened.status).toBe("pull_request_open");
  expect(requests.some((entry) => entry.endsWith("/merge"))).toBe(false);
});

const branchHost = (pr: Record<string, unknown>, refSha: string | null) => {
  const calls: string[] = [];
  const fetcher = vi.fn(async (url: URL | string, init?: RequestInit) => {
    const call = `${init?.method} ${new URL(url).pathname}`;
    calls.push(call);
    if (call.startsWith("GET") && call.includes("/pulls/")) return Response.json(pr);
    if (call.startsWith("DELETE")) return new Response(null, { status: 204 });
    return refSha ? Response.json({ object: { sha: refSha } }) : new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  return { calls, client: new PullRequestClient("t0ken", fetcher, []) };
};
const head = "a".repeat(40);
const mergedPull = { merged: true, head: { sha: head, ref: "feat/x-1", repo: { full_name: "acme/app" } } };
const appRepo = { provider: "github" as const, owner: "acme", name: "app" };

test("the branch of a merged pull request is deleted", async () => {
  const host = branchHost(mergedPull, head);
  await host.client.deleteMergedBranch(appRepo, 7);
  expect(host.calls.at(-1)).toBe("DELETE /repos/acme/app/git/refs/heads/feat/x-1");
});

test("a branch is kept when it has new commits, is from a fork, or its pull request was not merged", async () => {
  for (const [pull, sha] of [
    [mergedPull, "b".repeat(40)],
    [{ ...mergedPull, head: { ...mergedPull.head, repo: { full_name: "someone/app" } } }, head],
    [{ ...mergedPull, merged: false }, head],
  ] as const) {
    const host = branchHost(pull, sha);
    await host.client.deleteMergedBranch(appRepo, 7);
    expect(host.calls.filter((call) => call.startsWith("DELETE"))).toEqual([]);
  }
});

test("a branch the host already deleted is not an error", async () => {
  const host = branchHost(mergedPull, null);
  await expect(host.client.deleteMergedBranch(appRepo, 7)).resolves.toBeUndefined();
});
