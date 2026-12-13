import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { AgentRun } from "../src/agents/runner.ts";
import { finishMerge, startMerge } from "../src/delivery/conflicts.ts";
import { deliverWork } from "../src/delivery/publish.ts";
import { githubReleases } from "../src/releases/github.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { markMergedDependencies } from "../src/server/merge-watch.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { JobStore, NoConflictError } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";
import { runGit } from "../src/workspaces/local.ts";

const identity = { name: "Dana", email: "dana@example.com" };

/** A repository whose pull request branch and main both changed a.txt. */
function conflicted(change: "edit" | "delete" = "edit") {
  const root = mkdtempSync(join(tmpdir(), "factory-conflicts-"));
  const repository = join(root, "repo");
  const workspaces = join(root, "workspaces");
  mkdirSync(repository);
  mkdirSync(workspaces);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repository,
      encoding: "utf8",
      env: { NODE_ENV: "test", PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" },
    }).trim();
  const commit = (message: string) => {
    git("add", "-A");
    git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };

  git("init", "-q", "-b", "main");
  writeFileSync(join(repository, "a.txt"), "start\n");
  commit("chore: start");
  git("switch", "-q", "-c", "feat/x");
  writeFileSync(join(repository, "a.txt"), "from the branch\n");
  const tip = commit("feat: branch work");
  git("switch", "-q", "main");

  if (change === "edit") {
    writeFileSync(join(repository, "a.txt"), "from main\n");
  } else {
    rmSync(join(repository, "a.txt"));
  }

  const base = commit("Not a conventional message from someone else");
  git("update-ref", "refs/remotes/origin/feat/x", tip);
  git("update-ref", "refs/remotes/origin/main", base);

  return { root, repository, workspaces, base, tip, git, remove: () => rmSync(root, { recursive: true, force: true }) };
}

function branchWorkspace(repo: ReturnType<typeof conflicted>) {
  const path = join(repo.workspaces, "fix");
  repo.git("worktree", "add", "-q", "-b", "feat/x-fix-2", path, repo.tip);
  return { path, branch: "feat/x-fix-2", commit: repo.tip };
}

test("merging main reports the conflicted files, and a resolved merge is committed", async () => {
  const repo = conflicted();

  try {
    const workspace = branchWorkspace(repo);
    expect(await startMerge(workspace, repo.base, identity)).toEqual({ files: ["a.txt"] });

    writeFileSync(join(workspace.path, "a.txt"), "both\n");
    expect(await finishMerge(workspace, repo.base, ["a.txt"], "main", identity)).toBeNull();

    const log = (...args: string[]) => execFileSync("git", args, { cwd: workspace.path, encoding: "utf8" }).trim();
    expect(log("log", "-1", "--format=%s|%an")).toBe("chore: merge main and resolve conflicts|Dana");
    expect(log("log", "-1", "--format=%P").split(" ")).toEqual([repo.tip, repo.base]);
  } finally {
    repo.remove();
  }
});

test("a merge with conflict markers left in it is not committed", async () => {
  const repo = conflicted();

  try {
    const workspace = branchWorkspace(repo);
    await startMerge(workspace, repo.base, identity);

    expect(await finishMerge(workspace, repo.base, ["a.txt"], "main", identity)).toContain("a.txt");
  } finally {
    repo.remove();
  }
});

// Git leaves no markers here, so committing would silently pick a side.
test("a file changed on one side and deleted on the other is left to a person", async () => {
  const repo = conflicted("delete");

  try {
    const workspace = branchWorkspace(repo);

    expect(await startMerge(workspace, repo.base, identity)).toMatchObject({
      unsupported: expect.stringContaining("a.txt"),
    });
  } finally {
    repo.remove();
  }
});

async function runFix(resolve: boolean, lease: Record<string, unknown> = {}) {
  const repo = conflicted();
  const jobId = randomUUID();
  const prompts: string[] = [];
  const reports: Record<string, unknown>[] = [];
  const deliver = vi.fn(async () => ({
    status: "pull_request_open" as const,
    branch: "feat/x",
    headSha: "b".repeat(40),
    pullRequestUrl: "https://github.com/acme/app/pull/7",
    pullRequestNumber: 7,
    detail: "Pushed.",
  }));
  const job = {
    repositoryId: "repo-1",
    title: "T",
    description: "",
    provider: "claude" as const,
    workerId: null,
    changeType: "feat" as const,
    id: jobId,
    state: "claimed" as const,
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const conflict = { branch: "feat/x", pullRequestNumber: 7, pullRequestUrl: "https://github.com/acme/app/pull/7" };
  const options: WorkerExecutionOptions = {
    apiUrl: "https://factory.example",
    credential: `worker_${"a".repeat(43)}`,
    repositories: new Map([
      [
        job.repositoryId,
        {
          repositoryPath: repo.repository,
          workspaceRoot: repo.workspaces,
          baseCommit: repo.base,
          hooksPath: repo.root,
        },
      ],
    ]),
    runner: { executable: "agent", env: { PATH: process.env.PATH! }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
    supportedProviders: ["claude"],
    platform: "linux",
    commitIdentity: identity,
    publish: { tokens: { github: "token-token" } },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const action = String(input).split("/").pop()!;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;

      if (action === "claim") {
        return Response.json({
          lease: {
            attemptId: randomUUID(),
            generation: 2,
            expiresAt: Date.now() + 10_000,
            job,
            ...("continues" in lease ? {} : { conflict }),
            ...lease,
            deliveryMode: "auto_merge",
            repository: {
              provider: "github",
              owner: "acme",
              name: "app",
              defaultBranch: "main",
              knowledge: "## Note: Use pnpm",
            },
          },
          serverNow: Date.now(),
        });
      }

      if (action === "heartbeat")
        return Response.json({ expiresAt: Date.now() + 10_000, answer: null, serverNow: Date.now() });
      if (action === "report") reports.push(body);
      return Response.json({ job: { id: jobId, state: body.state } });
    }) as typeof fetch,
    start: async (config, prompt): Promise<AgentRun> => {
      prompts.push(prompt);

      if (resolve) {
        writeFileSync(join(config.cwd, "a.txt"), "both\n");
      }

      return {
        completion: Promise.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" }),
        stop: async () => {},
      };
    },
    verify: async () => true,
    deliver,
    inspectRepositoryConfig: async () => [],
    safetyMarginMs: 100,
  };

  try {
    const result = await executeOneJob(options);
    const branch = result.status === "empty" ? "" : result.workspace.branch;
    const workspace = join(repo.workspaces, `${jobId}-2`);
    const merged = existsSync(workspace) ? readFileSync(join(workspace, "a.txt"), "utf8") : "";
    return { result, prompts, reports, deliver, merged, branch };
  } finally {
    repo.remove();
  }
}

test("the worker has the agent resolve the merge and pushes it to the same pull request", async () => {
  const { result, prompts, reports, deliver, merged } = await runFix(true);

  expect(result).toMatchObject({ status: "ready" });
  expect(prompts[0]).toContain("a.txt");
  expect(prompts[0]).toContain("## Note: Use pnpm");
  expect(merged).toBe("both\n");
  expect(deliver).toHaveBeenCalledWith(
    expect.objectContaining({
      existing: { branch: "feat/x", pullRequestNumber: 7, pullRequestUrl: "https://github.com/acme/app/pull/7" },
    }),
  );
  expect(reports.at(-1)).toMatchObject({ state: "ready", delivery: { pullRequestNumber: 7 } });
});

test("when the conflicts stay unresolved nothing is pushed and the job returns to Review", async () => {
  const { result, reports, deliver } = await runFix(false);

  expect(result).toMatchObject({ status: "ready" });
  expect(deliver).not.toHaveBeenCalled();
  expect(reports.at(-1)).toMatchObject({ state: "ready" });
  expect(reports.at(-1)).not.toHaveProperty("delivery");
});

test.each([
  [{ merged: false, state: "open", mergeable: false }, "conflicting"],
  [{ merged: false, state: "open", mergeable: null }, "checking"],
  [{ merged: false, state: "open", mergeable: true }, "open"],
])("GitHub's answer %o reads as %s", async (body, expected) => {
  const github = githubReleases({ token: "token", fetcher: async () => Response.json(body) });

  expect(await github.pullState("acme", "app", 7)).toBe(expected);
});

async function withFactory(run: (factory: ReturnType<typeof open>) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-conflict-store-"));
  const factory = open(join(dir, "factory.sqlite"));

  try {
    await run(factory);
  } finally {
    factory.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function open(path: string) {
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const repositories = new RepositoryStore(path);
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);
  const db = openDatabase(path);
  const app = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: ["claude"] }).token);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    isIdempotencyConflict: () => false,
  });
  const delivered = (state: "ready" | "done") => {
    const { job } = jobs.create({
      repositoryId: app.id,
      title: "T",
      description: "",
      provider: "claude",
      workerId: null,
    });
    db.prepare("UPDATE jobs SET state = ? WHERE id = ?").run(state, job.id);
    db.prepare(`INSERT INTO job_deliveries (job_id, generation, status, branch, pull_request_url, pull_request_number, detail,
      created_at) VALUES (?, 1, 'pull_request_open', 'feat/x', 'https://github.com/acme/app/pull/7', 7, 'd', 0)`).run(
      job.id,
    );
    db.prepare(`INSERT INTO job_attempts (id, job_id, generation, worker_id, request_id, state, lease_expires_at, created_at,
      updated_at, delivery_mode) SELECT ?, ?, 1, id, ?, 'ready', 0, 0, 0, 'open_pr' FROM workers LIMIT 1`).run(
      randomUUID(),
      job.id,
      randomUUID(),
    );
    return jobs.get(job.id)!;
  };

  return {
    path,
    jobs,
    claims,
    admin,
    delivered,
    credential,
    close: () => {
      db.close();
      settings.close();
      workers.close();
      repositories.close();
      claims.close();
      jobs.close();
    },
  };
}

test.each(["ready", "done"] as const)("a %s job whose pull request conflicts can be sent to have it fixed", (state) =>
  withFactory(async ({ jobs, claims, admin, delivered, credential }) => {
    const job = delivered(state);
    const fix = () =>
      admin(
        "fixJobConflicts",
        new Request("https://f.example/api/v1/jobs/x/fix-conflicts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: jobs.get(job.id)!.version }),
        }),
        { id: job.id },
      );

    expect(() => jobs.fixConflicts(job.id, job.version)).toThrow(NoConflictError);
    await markMergedDependencies(jobs, { pullState: async () => "conflicting" }, { everything: true });
    expect(jobs.conflicting([job.id])).toEqual(new Map([[job.id, 7]]));
    // GitHub not having worked it out yet changes nothing.
    await markMergedDependencies(jobs, { pullState: async () => "checking" }, { everything: true });
    expect(jobs.conflicting([job.id]).size).toBe(1);

    expect((await fix()).status).toBe(204);
    expect(jobs.get(job.id)).toMatchObject({ state: "queued" });

    const lease = claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    expect(lease.conflict).toEqual({
      branch: "feat/x",
      pullRequestNumber: 7,
      pullRequestUrl: "https://github.com/acme/app/pull/7",
    });

    const owned = { attemptId: lease.attemptId, generation: lease.generation, workerId: lease.workerId };
    claims.reportState(owned, "working");
    claims.reportState(owned, "verifying");
    claims.reportState(owned, "ready");
    // The request is used up: sending the job back later is an ordinary rework.
    jobs.sendBack(job.id, jobs.get(job.id)!.version, "again");
    expect(claims.claimForCredential(credential, randomUUID(), ["claude"])!.conflict).toBeUndefined();
  }),
);

test("a resolved merge is pushed to the existing branch, with no new pull request and no automatic merge", async () => {
  const repo = conflicted();

  try {
    const workspace = branchWorkspace(repo);
    await startMerge(workspace, repo.base, identity);
    writeFileSync(join(workspace.path, "a.txt"), "both\n");
    await finishMerge(workspace, repo.base, ["a.txt"], "main", identity);
    const pushed: string[][] = [];
    const fetcher = vi.fn();

    const report = await deliverWork({
      job: { id: randomUUID(), title: "T", description: "", changeType: "feat" },
      generation: 2,
      workspace,
      target: { provider: "github", owner: "acme", name: "app", defaultBranch: "main" },
      mode: "auto_merge",
      token: "token-token",
      askpass: join(repo.root, "askpass"),
      identity,
      fetcher: fetcher as unknown as typeof fetch,
      existing: { branch: "feat/x", pullRequestNumber: 7, pullRequestUrl: "https://github.com/acme/app/pull/7" },
      git: async (cwd, args, options) => {
        if (args[0] === "push") {
          pushed.push(args);
          return "";
        }

        return runGit(cwd, args, options);
      },
    });

    expect(report).toMatchObject({ status: "pull_request_open", branch: "feat/x", pullRequestNumber: 7 });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toContain("HEAD:refs/heads/feat/x");
    expect(pushed[0]).not.toContain("--force");
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    repo.remove();
  }
});

test("markers the agent committed itself are caught too", async () => {
  const repo = conflicted();

  try {
    const workspace = branchWorkspace(repo);
    await startMerge(workspace, repo.base, identity);
    await runGit(workspace.path, ["add", "-A"]);
    await runGit(workspace.path, ["commit", "-q", "-m", "chore: merge"], {
      env: { GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@x" },
    });

    expect(await finishMerge(workspace, repo.base, ["a.txt"], "main", identity)).toContain("a.txt");
  } finally {
    repo.remove();
  }
});

const previous = { branch: "feat/x", pullRequestNumber: 7, pullRequestUrl: "https://github.com/acme/app/pull/7" };

test("a sent-back job starts from its previous attempt and delivers to the same pull request", async () => {
  const { result, prompts, deliver, merged, branch } = await runFix(false, {
    continues: previous,
    feedback: "Use blue.",
  });

  expect(result).toMatchObject({ status: "ready" });
  expect(merged).toBe("from the branch\n");
  expect(branch).toBe("feat/x-r2");
  expect(prompts[0]).toContain("already on this branch");
  expect(prompts[0]).toContain("Use blue.");
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ existing: { ...previous, rework: true } }));
});

test("when the previous branch is gone the job starts again from the default branch", async () => {
  const { result, prompts, deliver, branch } = await runFix(false, {
    continues: { ...previous, branch: "feat/gone" },
  });

  expect(result).toMatchObject({ status: "ready" });
  expect(branch).not.toContain("gone");
  expect(prompts[0]).not.toContain("already on this branch");
  expect(deliver).toHaveBeenCalledWith(expect.not.objectContaining({ existing: expect.anything() }));
});

test.each([
  ["waiting for review", { status: "pull_request_open" }, true],
  ["not merged", { status: "not_merged" }, true],
  ["merged", { status: "merged" }, false],
  ["closed", { status: "pull_request_open", closed: 1 }, false],
] as const)("a sent-back job whose pull request is %s continues it: %#", (_name, delivery, continues) =>
  withFactory(({ jobs, claims, delivered, credential, path }) => {
    const job = delivered("ready");
    const db = openDatabase(path);
    db.prepare("UPDATE job_deliveries SET status = ?, closed = ? WHERE job_id = ?").run(
      delivery.status,
      "closed" in delivery ? delivery.closed : 0,
      job.id,
    );
    db.prepare("UPDATE execution_settings SET delivery_mode = 'open_pr'").run();
    db.close();
    jobs.sendBack(job.id, jobs.get(job.id)!.version, "again");

    const lease = claims.claimForCredential(credential, randomUUID(), ["claude"])!;

    expect(lease.continues).toEqual(
      continues
        ? { branch: "feat/x", pullRequestNumber: 7, pullRequestUrl: "https://github.com/acme/app/pull/7" }
        : undefined,
    );
  }),
);

/** Delivery of a continued attempt, with GitHub faked: `commit` says whether the agent added anything. */
async function redeliver(mode: "auto_merge" | "open_pr", commit: boolean) {
  const repo = conflicted();
  const requests: string[] = [];

  try {
    const workspace = branchWorkspace(repo);

    if (commit) {
      writeFileSync(join(workspace.path, "b.txt"), "more\n");
    }

    const fetcher = vi.fn(async (input: URL | string, init?: RequestInit) => {
      const call = `${init?.method} ${new URL(input).pathname}`;
      requests.push(call);
      // The pull request is already open, so GitHub refuses a second one and lists the first.
      return call.startsWith("POST")
        ? Response.json({}, { status: 422 })
        : Response.json([{ number: 7, html_url: previous.pullRequestUrl, head: { sha: "c".repeat(40) } }]);
    });
    const report = await deliverWork({
      job: { id: randomUUID(), title: "T", description: "", changeType: "feat" },
      generation: 2,
      workspace,
      target: { provider: "github", owner: "acme", name: "app", defaultBranch: "main" },
      mode,
      token: "token-token",
      askpass: join(repo.root, "askpass"),
      identity,
      fetcher: fetcher as unknown as typeof fetch,
      existing: { ...previous, rework: true },
      git: async (cwd, args, options) => (args[0] === "push" ? "" : runGit(cwd, args, options)),
    });

    return { report, requests };
  } finally {
    repo.remove();
  }
}

test("new commits go to the same pull request, which merges by itself again", async () => {
  const { report } = await redeliver("auto_merge", true);

  expect(report).toMatchObject({
    status: "pull_request_open",
    branch: "feat/x",
    pullRequestNumber: 7,
    mergeWhenGreen: true,
  });
});

test("with review delivery the same pull request waits for the person", async () => {
  const { report } = await redeliver("open_pr", true);

  expect(report).toMatchObject({ status: "pull_request_open", pullRequestNumber: 7 });
  expect(report.mergeWhenGreen).toBeUndefined();
});

test("an attempt that adds nothing keeps the pull request as it was", async () => {
  const { report, requests } = await redeliver("auto_merge", false);

  expect(report).toMatchObject({ status: "pull_request_open", pullRequestNumber: 7 });
  expect(report.mergeWhenGreen).toBeUndefined();
  expect(requests).toEqual([]);
});
