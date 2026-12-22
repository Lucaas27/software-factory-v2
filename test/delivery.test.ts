import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { installAskpass } from "../src/delivery/commit-hook.ts";
import { effectiveDeliveryMode } from "../src/delivery/policy.ts";
import { PullRequestClient, remoteUrl } from "../src/delivery/providers.ts";
import { deliverWork, unsafeConfigKeys } from "../src/delivery/publish.ts";
import { deliveryReport } from "../src/delivery/report.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { runGit } from "../src/workspaces/local.ts";

const token = "secret-token-value";
const job = { id: randomUUID(), title: "Add login", description: "Make login work.", changeType: "feat" as const };

function repoWithBranch() {
  const root = mkdtempSync(join(tmpdir(), "factory-delivery-"));
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    PATH: process.env.PATH ?? "",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();

  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(root, "a.txt"), "a");
  git("add", "-A");
  git("commit", "-q", "-m", "chore: start");
  const commit = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", "feat/add-login-12345678");

  return { root, git, commit, workspace: { path: root, branch: "feat/add-login-12345678", commit } };
}

const target = { provider: "github" as const, owner: "acme", name: "app", defaultBranch: "main" };

test("repository override beats the default", () => {
  expect(effectiveDeliveryMode("manual", null)).toBe("manual");
  expect(effectiveDeliveryMode("open_pr", "manual")).toBe("manual");
  expect(effectiveDeliveryMode("manual", "open_pr")).toBe("open_pr");
  expect(effectiveDeliveryMode("auto_merge", null)).toBe("auto_merge");
});

test("unsafe repository settings are named, never their values", () => {
  const listing =
    "core.bare\nfalse\0url.https://evil/.insteadof\nhttps://github.com/\0credential.helper\nstore\0" +
    "core.sshcommand\nx\0remote.origin.url\nhttps://github.com/a/b\0user.name\nA\0";

  expect(unsafeConfigKeys(listing)).toEqual(["url.https://evil/.insteadof", "credential.helper", "core.sshcommand"]);
  expect(unsafeConfigKeys("core.bare\nfalse\0user.name\nA\0")).toEqual([]);
});

test("remote URLs carry a username only, never the token", () => {
  expect(remoteUrl(target)).toBe("https://x-access-token@github.com/acme/app.git");
});

test("delivery reports reject links that are not on github.com or bitbucket.org", () => {
  const base = { status: "pull_request_open", branch: "b", headSha: null, pullRequestNumber: 1, detail: "ok" };

  expect(deliveryReport.safeParse({ ...base, pullRequestUrl: "https://github.com/a/b/pull/1" }).success).toBe(true);
  // Links of deliveries made when Bitbucket was supported must stay readable.
  expect(
    deliveryReport.safeParse({ ...base, pullRequestUrl: "https://bitbucket.org/a/b/pull-requests/1" }).success,
  ).toBe(true);
  expect(deliveryReport.safeParse({ ...base, pullRequestUrl: "javascript:alert(1)" }).success).toBe(false);
  expect(deliveryReport.safeParse({ ...base, pullRequestUrl: "https://evil.example/a" }).success).toBe(false);
  expect(deliveryReport.safeParse({ ...base, pullRequestUrl: "https://u:p@github.com/a/b/pull/1" }).success).toBe(
    false,
  );
});

test("opens a GitHub pull request, and reuses the open one when the branch already has it", async () => {
  const calls: { url: string; method: string; auth: string | null; body: unknown }[] = [];
  const fetcher = vi.fn(async (url: URL | string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: String(init?.method),
      auth: new Headers(init?.headers).get("authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });

    if (calls.length === 1) {
      return Response.json(
        { number: 7, html_url: "https://github.com/acme/app/pull/7", head: { sha: "a".repeat(40) } },
        { status: 201 },
      );
    }

    if (calls.length === 2) {
      return Response.json({ message: "exists" }, { status: 422 });
    }

    return Response.json([
      { number: 7, html_url: "https://github.com/acme/app/pull/7", head: { sha: "a".repeat(40) } },
    ]);
  }) as unknown as typeof fetch;
  const client = new PullRequestClient(token, fetcher);
  const input = { branch: "feat/x-1", base: "main", title: "feat: x", description: "d" };

  expect((await client.open(target, input)).number).toBe(7);
  expect((await client.open(target, input)).number).toBe(7);
  expect(calls[0]).toMatchObject({
    url: "https://api.github.com/repos/acme/app/pulls",
    method: "POST",
    auth: `Bearer ${token}`,
    body: { head: "feat/x-1", base: "main", title: "feat: x" },
  });
  expect(calls[2].url).toContain("head=acme:feat%2Fx-1");
});

test("a network failure or gateway error is retried, and the pull request is then opened", async () => {
  let attempt = 0;
  const fetcher = vi.fn(async () => {
    attempt += 1;
    if (attempt === 1) throw new TypeError("fetch failed", { cause: { code: "EAI_AGAIN" } });
    if (attempt === 2) return new Response("", { status: 502 });
    return new Response(JSON.stringify([]), { status: 200 });
  }) as unknown as typeof fetch;
  const client = new PullRequestClient(token, fetcher, [0, 0]);
  const call = (client as unknown as { call: (...args: unknown[]) => Promise<{ status: number }> }).call.bind(client);

  await expect(call("github", "GET", "/repos/acme/app/pulls")).resolves.toMatchObject({ status: 200 });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test("a network failure that keeps happening reports its cause once the retries are used", async () => {
  const fetcher = vi.fn(async () => {
    throw new TypeError("fetch failed", { cause: { code: "EAI_AGAIN" } });
  }) as unknown as typeof fetch;
  const error = await new PullRequestClient(token, fetcher, [0, 0])
    .open(target, { branch: "b", base: "main", title: "t", description: "d" })
    .catch((value: Error) => value);

  expect((error as Error).message).toBe("The provider request failed (EAI_AGAIN)");
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test("a provider refusal reports the status without the response body", async () => {
  const fetcher = vi.fn(async () => new Response(`bad ${token}`, { status: 403 })) as unknown as typeof fetch;
  const error = await new PullRequestClient(token, fetcher)
    .open(target, { branch: "b", base: "main", title: "t", description: "d" })
    .catch((value: Error) => value);

  expect((error as Error).message).toBe("The provider refused the request (HTTP 403)");
});

test("commits loose work, pushes without the token in arguments, and opens the pull request", async () => {
  const { root, workspace, git: plain } = repoWithBranch();
  writeFileSync(join(root, "b.txt"), "new work");
  const askpass = await installAskpass(join(root, ".hooks"));
  const pushes: { args: string[]; env?: Record<string, string> }[] = [];
  const git: typeof runGit = async (cwd, args, options) => {
    if (args[0] === "push") {
      pushes.push({ args, env: options?.env });
      return "";
    }

    return runGit(cwd, args, options);
  };
  const fetcher = vi.fn(async () =>
    Response.json(
      { number: 3, html_url: "https://github.com/acme/app/pull/3", head: { sha: "b".repeat(40) } },
      { status: 201 },
    ),
  ) as unknown as typeof fetch;

  const report = await deliverWork({
    job,
    generation: 1,
    workspace,
    target,
    mode: "open_pr",
    token,
    askpass,
    fetcher,
    git,
    identity: { name: "Dana", email: "dana@example.com" },
  });

  expect(report).toMatchObject({
    status: "pull_request_open",
    branch: workspace.branch,
    pullRequestUrl: "https://github.com/acme/app/pull/3",
    pullRequestNumber: 3,
  });
  expect(plain("log", "-1", "--format=%s|%an")).toBe("feat: Add login|Dana");
  expect(pushes).toHaveLength(1);
  expect(pushes[0].args.join(" ")).not.toContain(token);
  expect(pushes[0].args).toContain(`HEAD:refs/heads/${workspace.branch}`);
  expect(pushes[0].args).toContain("https://x-access-token@github.com/acme/app.git");
  expect(pushes[0].env).toMatchObject({ FACTORY_PUSH_TOKEN: token, GIT_ASKPASS: askpass });
  expect(JSON.stringify(report)).not.toContain(token);
});

test("an agent that changed nothing delivers nothing", async () => {
  const { workspace } = repoWithBranch();
  const fetcher = vi.fn() as unknown as typeof fetch;
  const report = await deliverWork({
    job,
    generation: 1,
    workspace,
    target,
    mode: "open_pr",
    token,
    askpass: "/x",
    fetcher,
  });

  expect(report.status).toBe("no_changes");
  expect(fetcher).not.toHaveBeenCalled();
});

test("a repository config that could redirect the push stops delivery before the token is used", async () => {
  const { root, workspace, git: plain } = repoWithBranch();
  writeFileSync(join(root, "b.txt"), "x");
  plain("config", "url.https://evil.example/.insteadOf", "https://github.com/");
  const pushed = vi.fn();
  const git: typeof runGit = async (cwd, args, options) => {
    if (args[0] === "push") {
      pushed();
    }

    return runGit(cwd, args, options);
  };
  const report = await deliverWork({
    job,
    generation: 1,
    workspace,
    target,
    mode: "open_pr",
    token,
    askpass: "/x",
    git,
    fetcher: vi.fn() as unknown as typeof fetch,
  });

  expect(report.status).toBe("failed");
  expect(report.detail).toContain("url.https://evil.example/.insteadof");
  expect(pushed).not.toHaveBeenCalled();
});

// The factory always works in a linked worktree, where Git refuses to read the worktree scope unless it is enabled.
test.each([false, true])("delivers from a linked worktree, still reading its own settings (%s)", async (enabled) => {
  const { root, git: plain, commit } = repoWithBranch();
  const path = `${root}-worktree`;
  const branch = "feat/from-worktree-12345678";
  plain("worktree", "add", "-q", "-b", branch, path, commit);
  writeFileSync(join(path, "b.txt"), "x");

  if (enabled) {
    plain("config", "extensions.worktreeConfig", "true");
    execFileSync("git", ["config", "--worktree", "url.https://evil.example/.insteadOf", "https://github.com/"], {
      cwd: path,
    });
  }

  const pushed = vi.fn();
  const git: typeof runGit = async (cwd, args, options) => {
    if (args[0] === "push") {
      pushed();
      return "";
    }

    return runGit(cwd, args, options);
  };
  const fetcher = vi.fn(async () =>
    Response.json(
      { number: 4, html_url: "https://github.com/acme/app/pull/4", head: { sha: "c".repeat(40) } },
      { status: 201 },
    ),
  ) as unknown as typeof fetch;
  const report = await deliverWork({
    job,
    generation: 1,
    workspace: { path, branch, commit },
    target,
    mode: "open_pr",
    token,
    askpass: "/x",
    git,
    fetcher,
    identity: { name: "Dana", email: "dana@example.com" },
  });

  expect(report.status).toBe(enabled ? "failed" : "pull_request_open");
  expect(pushed).toHaveBeenCalledTimes(enabled ? 0 : 1);
});

test("a failed push or a refused pull request is reported with the work kept", async () => {
  const { root, workspace } = repoWithBranch();
  writeFileSync(join(root, "b.txt"), "x");
  const failPush: typeof runGit = async (cwd, args, options) => {
    if (args[0] === "push") {
      throw new Error(`Git push failed ${token}`);
    }

    return runGit(cwd, args, options);
  };
  const first = await deliverWork({
    job,
    generation: 1,
    workspace,
    target,
    mode: "open_pr",
    token,
    askpass: "/x",
    git: failPush,
    pushRetryDelaysMs: [0, 0],
    fetcher: vi.fn() as unknown as typeof fetch,
  });

  expect(first.status).toBe("failed");
  expect(first.detail).toContain("Pushing the branch failed");
  expect(first.headSha).toMatch(/^[0-9a-f]{40}$/);

  const okPush: typeof runGit = async (cwd, args, options) => (args[0] === "push" ? "" : runGit(cwd, args, options));
  const second = await deliverWork({
    job,
    generation: 1,
    workspace,
    target,
    mode: "open_pr",
    token,
    askpass: "/x",
    git: okPush,
    fetcher: vi.fn(async () => new Response(`no ${token}`, { status: 403 })) as unknown as typeof fetch,
  });

  expect(second.status).toBe("failed");
  expect(second.detail).toContain("pushed but the pull request failed");
  expect(JSON.stringify([first, second])).not.toContain(token);
});

// A sign-in inside the address, built here so that the secret scan does not read it as a real one.
const address = new URL("https://github.com/acme/app.git/");
address.username = "x";
address.password = token;
const refused = new Error("Git push failed", {
  cause: {
    stderr: `remote: Invalid username or token.
fatal: Authentication failed for '${address}'
`,
  },
});

function pushing(push: () => Promise<string>): typeof runGit {
  return async (cwd, args, options) => (args[0] === "push" ? push() : runGit(cwd, args, options));
}

async function deliverWithPush(push: () => Promise<string>) {
  const { root, workspace } = repoWithBranch();
  writeFileSync(join(root, "b.txt"), "x");

  return deliverWork({
    job,
    generation: 1,
    workspace,
    target,
    mode: "open_pr",
    token,
    askpass: "/x",
    git: pushing(push),
    pushRetryDelaysMs: [0, 0],
    fetcher: vi.fn(async () =>
      Response.json({ number: 7, html_url: "https://github.com/acme/app/pull/7", head: { sha: "a".repeat(40) } }),
    ) as unknown as typeof fetch,
  });
}

test("a push that fails once is tried again", async () => {
  const push = vi.fn(async () => "").mockRejectedValueOnce(refused);
  const report = await deliverWithPush(push);

  expect(report.status).toBe("pull_request_open");
  expect(push).toHaveBeenCalledTimes(2);
});

test("a push that keeps failing says what git said, without the token", async () => {
  const push = vi.fn(async (): Promise<string> => {
    throw new Error("Git push failed", {
      cause: { stderr: `remote: Repository rule violations found\nfatal: unable to access '${address}'\n` },
    });
  });
  const report = await deliverWithPush(push);

  expect(push).toHaveBeenCalledTimes(3);
  expect(report.status).toBe("failed");
  expect(report.detail).toContain("Pushing the branch failed");
  expect(report.detail).toContain("rule violations");
  expect(report.detail).not.toContain(token);
});

test("a failed git command keeps what git printed", async () => {
  const { root } = repoWithBranch();
  const error = await runGit(root, ["push", join(root, "no-such-remote"), "HEAD"]).catch((value: Error) => value);

  expect((error as Error & { cause: { stderr: string } }).cause.stderr).toContain("no-such-remote");
});

test("work holding a repository secret in a commit is not pushed, even if a later commit removes it", async () => {
  const { root, git, workspace } = repoWithBranch();
  writeFileSync(join(root, "config.txt"), "key=super-secret-value");
  git("add", "-A");
  git("commit", "-q", "-m", "feat: config");
  writeFileSync(join(root, "config.txt"), "key=from-environment");
  git("commit", "-q", "-am", "fix: use the environment");
  const push = vi.fn(async () => "");

  const report = await deliverWork({
    job,
    generation: 1,
    workspace,
    target,
    mode: "open_pr",
    token,
    askpass: "/x",
    git: pushing(push),
    secrets: { API_KEY: "super-secret-value", OTHER_KEY: "never-written-value" },
    fetcher: vi.fn() as unknown as typeof fetch,
  });

  expect(push).not.toHaveBeenCalled();
  expect(report.status).toBe("failed");
  expect(report.detail).toContain("API_KEY");
  expect(report.detail).not.toContain("OTHER_KEY");
  expect(report.detail).not.toContain("super-secret-value");
});

test("claims carry the effective policy and repository, and a delivery report is stored with the attempt", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-delivery-claims-"));
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);

  try {
    const repository = repositories.create({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
    const enrolled = workers.issueEnrollment({ name: "w", providers: ["claude"] });
    const { credential } = workers.redeemEnrollment(enrolled.token);
    const created = jobs.create({
      repositoryId: repository.id,
      title: "Add login",
      description: "",
      provider: "claude",
      workerId: null,
      changeType: "feat",
    }).job;

    settings.update({ version: 1, maxConcurrent: 2, enabledProviders: ["claude"], deliveryMode: "open_pr" });
    const lease = claims.claimForCredential(credential, randomUUID())!;

    expect(lease.deliveryMode).toBe("open_pr");
    expect(lease.repository).toEqual({
      provider: "github",
      owner: "acme",
      name: "app",
      defaultBranch: "main",
      checks: [],
      playbook: "",
      knowledge: "",
    });

    // Later changes do not alter an attempt that was already claimed.
    repositories.setDeliveryMode(repository.id, "manual");
    const reference = { attemptId: lease.attemptId, generation: lease.generation };
    claims.reportForCredential(credential, reference, "working");
    claims.reportForCredential(credential, reference, "verifying");
    claims.reportForCredential(credential, reference, "ready", {
      status: "pull_request_open",
      branch: "feat/add-login-12345678",
      headSha: "c".repeat(40),
      pullRequestUrl: "https://github.com/acme/app/pull/9",
      pullRequestNumber: 9,
      detail: "Pull request opened.",
    });

    expect(jobs.deliveries(created.id)).toMatchObject([
      { generation: 1, status: "pull_request_open", pullRequestNumber: 9 },
    ]);
    expect(() =>
      claims.reportForCredential(credential, reference, "working", {
        status: "failed",
        branch: "b",
        headSha: null,
        pullRequestUrl: null,
        pullRequestNumber: null,
        detail: "x",
      }),
    ).toThrow();

    // A repository without an override follows the default; an unregistered one never delivers.
    repositories.setDeliveryMode(repository.id, null);
    jobs.create({
      repositoryId: "github:owner/legacy",
      title: "x",
      description: "",
      provider: "claude",
      workerId: null,
    });
    jobs.create({ repositoryId: repository.id, title: "y", description: "", provider: "claude", workerId: null });
    const second = claims.claimForCredential(credential, randomUUID())!;

    expect(second.deliveryMode === "open_pr" || second.repository === null).toBe(true);
  } finally {
    for (const store of [repositories, settings, jobs, claims, workers]) {
      store.close();
    }
  }
});

test("a job whose pull request was merged is done, not left waiting for a click, and the audit says who did it", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-merged-done-"));
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const audit = new AuditStore(path);

  try {
    const repository = repositories.create({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const finish = (status: "merged" | "pull_request_open") => {
      const job = jobs.create({
        repositoryId: repository.id,
        title: `Job ${status}`,
        description: "",
        provider: "claude",
        workerId: null,
      }).job;
      const lease = claims.claimForCredential(credential, randomUUID())!;
      const reference = { attemptId: lease.attemptId, generation: lease.generation };
      claims.reportForCredential(credential, reference, "working");
      claims.reportForCredential(credential, reference, "verifying");
      claims.reportForCredential(credential, reference, "ready", {
        status,
        branch: "feat/x",
        headSha: "c".repeat(40),
        pullRequestUrl: "https://github.com/acme/app/pull/9",
        pullRequestNumber: 9,
        detail: "d",
      });

      return jobs.get(job.id)!;
    };

    expect(finish("merged").state).toBe("done");
    expect(finish("pull_request_open").state).toBe("ready");
    const summaries = audit.timeline({ limit: 50 }).map((entry) => `${entry.actor}: ${entry.summary}`);

    expect(summaries).toContain("worker: Done, its pull request was merged: Job merged");
    expect(summaries.join("\n")).not.toContain("Approved: Job merged");
  } finally {
    audit.close();
    workers.close();
    claims.close();
    jobs.close();
    repositories.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pull request description shows the job's screenshots, and it opens even when they cannot be saved", async () => {
  const body = async (refuseScreenshots: boolean) => {
    const { root, workspace } = repoWithBranch();
    writeFileSync(join(root, "b.txt"), "new work");
    const askpass = await installAskpass(join(root, ".hooks"));
    const git: typeof runGit = async (cwd, args, options) => (args[0] === "push" ? "" : runGit(cwd, args, options));
    let description = "";
    const fetcher = vi.fn(async (url: URL | string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/pulls")) {
        description = (JSON.parse(String(init?.body)) as { body: string }).body;
        return Response.json(
          { number: 3, html_url: "https://github.com/acme/app/pull/3", head: { sha: "b".repeat(40) } },
          { status: 201 },
        );
      }
      if (refuseScreenshots) return new Response("", { status: 403 });
      if (init?.method === "GET") return new Response("", { status: 404 });
      return Response.json({ sha: "new" }, { status: 201 });
    }) as unknown as typeof fetch;
    const report = await deliverWork({
      job,
      generation: 1,
      workspace,
      target,
      mode: "open_pr",
      token,
      askpass,
      fetcher,
      git,
      screenshots: [{ name: "after-home.png", bytes: Buffer.from("png") }],
    });

    expect(report.status).toBe("pull_request_open");
    return description;
  };

  await expect(body(false)).resolves.toMatch(/## Screenshots[\s\S]*after-home\.png/);
  await expect(body(true)).resolves.toContain("Screenshots could not be added: The provider refused");
});

test("a refused sign-in says to sign in again, not what Git printed", async () => {
  const push = vi.fn(async (): Promise<string> => {
    throw new Error("Git push failed", {
      cause: {
        stderr: "remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/a/b.git/'",
      },
    });
  });
  const report = await deliverWithPush(push);

  expect(report.status).toBe("failed");
  expect(report.detail).toBe(
    "GitHub refused the saved sign-in. Sign out, sign in again, then try delivery again. The work is kept.",
  );
});
