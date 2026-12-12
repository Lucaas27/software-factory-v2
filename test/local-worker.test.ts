import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { AgentRun, RunnerConfiguration } from "../src/agents/runner.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";
import { type Git, localRepositories } from "../src/workers/local-repositories.ts";

const sha = "a".repeat(40);
const target = { provider: "github" as const, owner: "octo", name: "hello", defaultBranch: "main" };

function fixture(git: Git, tokens?: { github: string }) {
  const root = mkdtempSync(join(tmpdir(), "factory-local-repos-"));
  const resolve = localRepositories({
    reposDir: join(root, "repos"),
    workspacesDir: join(root, "workspaces"),
    gitEnvironment: { PATH: "/usr/bin", HOME: join(root, "home") },
    tokens,
    git,
  });

  return { root, resolve };
}

test("a repository is cloned the first time, fetched afterwards, and starts from the default branch's newest commit", async () => {
  const calls: { args: string[]; env: Record<string, string> }[] = [];
  let cloned = false;
  const git: Git = async (args, _cwd, env) => {
    calls.push({ args, env });
    if (args.includes("rev-parse") && args.includes("--git-dir")) {
      if (!cloned) {
        throw new Error("not a repository");
      }
      return ".git";
    }
    if (args[0] === "clone") {
      cloned = true;
    }
    return args.includes("--verify") ? `${sha}\n` : "";
  };
  const { root, resolve } = fixture(git, { github: "tok-123" });

  try {
    const first = await resolve(target);
    expect(first).toMatchObject({ baseCommit: sha });
    expect(first!.repositoryPath).toBe(join(root, "repos", "github", "octo", "hello"));
    expect(
      calls.some((call) => call.args[0] === "clone" && call.args.at(-2) === "https://github.com/octo/hello.git"),
    ).toBe(true);
    // The token reaches Git only through the askpass helper's environment, never an argument.
    expect(JSON.stringify(calls.map((call) => call.args))).not.toContain("tok-123");
    expect(
      calls.every((call) => call.env.FACTORY_PUSH_TOKEN === "tok-123" && call.env.GIT_ASKPASS?.endsWith("/askpass")),
    ).toBe(true);
    expect(calls.every((call) => call.env.GIT_TERMINAL_PROMPT === "0")).toBe(true);

    calls.length = 0;
    await resolve(target);
    expect(calls.some((call) => call.args[0] === "clone")).toBe(false);
    expect(calls.some((call) => call.args[0] === "fetch")).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unsafe names and a missing target are refused before Git runs", async () => {
  const git = vi.fn<Git>(async () => `${sha}\n`);
  const { root, resolve } = fixture(git);

  try {
    expect(await resolve(null)).toBeUndefined();

    for (const bad of [
      { ...target, owner: "../etc" },
      { ...target, owner: "-flag" },
      { ...target, name: "a/b" },
      { ...target, name: "x y" },
      { ...target, defaultBranch: "--upload-pack=sh" },
      { ...target, defaultBranch: "a/../b" },
      { ...target, provider: "gitlab" as unknown as "github" },
    ]) {
      await expect(resolve(bad)).rejects.toThrow(/not safe/);
    }

    expect(git).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed download says what to check, and an unknown branch is reported", async () => {
  const failing: Git = async (args) => {
    if (args.includes("--git-dir")) {
      throw new Error("no");
    }
    throw new Error("network down https://github.com/octo/hello.git");
  };
  const first = fixture(failing);
  const second = fixture(async (args) => (args.includes("--verify") ? "not-a-commit" : ""));

  try {
    const error = await first.resolve(target).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("sign in with GitHub again");
    expect((error as Error).message).not.toContain("network down");
    await expect(second.resolve(target)).rejects.toThrow(/was not found/);
  } finally {
    rmSync(first.root, { recursive: true, force: true });
    rmSync(second.root, { recursive: true, force: true });
  }
});

test("the worker uses resolveRepository for a repository that is not in its list", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-local-exec-"));

  try {
    const jobId = randomUUID();
    const attemptId = randomUUID();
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
    const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const action = String(input).split("/").pop()!;
      const body = JSON.parse(String(init?.body));
      if (action === "claim") {
        return Response.json({
          lease: { attemptId, generation: 1, expiresAt: Date.now() + 3_000, job, repository: target },
          serverNow: Date.now(),
        });
      }
      if (action === "heartbeat")
        return Response.json({ expiresAt: Date.now() + 3_000, answer: null, serverNow: Date.now() });
      return Response.json({ job: { id: jobId, state: body.state } });
    });
    const resolveRepository = vi.fn(async () => ({
      repositoryPath: "/repo",
      workspaceRoot: root,
      baseCommit: sha,
    }));
    const createWorkspace = vi.fn(async () => ({ path: join(root, "job"), branch: "feat/x", commit: sha }));
    const options: WorkerExecutionOptions = {
      apiUrl: "http://127.0.0.1:3000",
      credential: `worker_${"a".repeat(43)}`,
      repositories: new Map(),
      resolveRepository,
      runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
      supportedProviders: ["claude"],
      platform: "linux",
      fetch: fetchStub as typeof fetch,
      start: vi.fn(
        async (_config: RunnerConfiguration): Promise<AgentRun> => ({
          completion: Promise.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" }),
          stop: async () => {},
        }),
      ),
      createWorkspace,
      verify: async () => true,
      listCommits: async () => [],
      inspectRepositoryConfig: async () => [],
      safetyMarginMs: 100,
    };

    await expect(executeOneJob(options)).resolves.toMatchObject({ status: "ready" });
    expect(resolveRepository).toHaveBeenCalledWith({ ...target, checks: [], playbook: "", knowledge: "" }, "repo-1");
    expect(createWorkspace).toHaveBeenCalledWith(
      { repositoryPath: "/repo", workspaceRoot: root },
      expect.objectContaining({ commit: sha }),
    );

    // Without a resolver the job is refused, as before.
    const refused = await executeOneJob({ ...options, resolveRepository: undefined }).catch((error: Error) => error);
    expect(refused instanceof Error ? refused.message : "ok").toMatch(/No trusted repository mapping/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function fakeCli(bin: string, name: string, out: string) {
  const seenJson = "JSON.stringify({ args: process.argv.slice(2), env: process.env })";
  const record = `require("fs").writeFileSync(process.argv[1], ${seenJson})`;
  writeFileSync(join(bin, name), `#!/bin/sh\nnode -e '${record}' "${out}" "$@"\n`);
  chmodSync(join(bin, name), 0o755);
}

test("signing Codex in for the factory uses its own folder and none of your environment", async () => {
  const { signInLocalAgent, localAgentHome } = await import("../src/workers/local.ts");
  const root = mkdtempSync(join(tmpdir(), "factory-local-login-"));
  const bin = join(root, "bin");
  const out = join(root, "seen.json");
  mkdirSync(bin);
  fakeCli(bin, "codex", out);

  try {
    const code = await signInLocalAgent({
      dataDir: join(root, "data"),
      databasePath: join(root, "factory.sqlite"),
      provider: "codex",
      environment: { PATH: `${bin}:${process.env.PATH}`, SECRET_THING: "zzqq-secret-2", OPENAI_API_KEY: "x" },
    });
    const seen = JSON.parse(readFileSync(out, "utf8")) as { args: string[]; env: Record<string, string> };
    const home = localAgentHome(join(root, "data"), "codex");

    expect(code).toBe(0);
    expect(seen.args).toEqual(["login"]);
    expect(seen.env.HOME).toBe(home);
    expect(seen.env.CODEX_HOME).toBe(join(home, ".codex"));
    expect(JSON.stringify(seen.env)).not.toContain("zzqq-secret-2");
    expect(seen.env.OPENAI_API_KEY).toBeUndefined();
    await expect(
      signInLocalAgent({ dataDir: root, databasePath: join(root, "factory.sqlite"), provider: "copilot" }),
    ).rejects.toThrow(/not "copilot"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("signing Claude in runs setup-token as you and seals the pasted token for Claude only", async () => {
  const { signInLocalAgent } = await import("../src/workers/local.ts");
  const { TokenStore } = await import("../src/storage/tokens.ts");
  const root = mkdtempSync(join(tmpdir(), "factory-local-claude-"));
  const bin = join(root, "bin");
  const out = join(root, "seen.json");
  const databasePath = join(root, "factory.sqlite");
  const secretKey = randomBytes(32);
  mkdirSync(bin);
  fakeCli(bin, "claude", out);

  try {
    const code = await signInLocalAgent({
      dataDir: join(root, "data"),
      databasePath,
      secretKey,
      provider: "claude",
      environment: { PATH: `${bin}:${process.env.PATH}`, HOME: "/Users/someone" },
      ask: async () => "  sk-ant-oat01-zzqqToken5678  ",
    });
    const seen = JSON.parse(readFileSync(out, "utf8")) as { args: string[]; env: Record<string, string> };
    const store = new TokenStore(databasePath, { secretKey });

    try {
      expect(code).toBe(0);
      expect(seen.args).toEqual(["setup-token"]);
      // setup-token runs as you, so the browser flow and the Keychain work as usual.
      expect(seen.env.HOME).toBe("/Users/someone");
      expect(store.read("claude_oauth")).toBe("sk-ant-oat01-zzqqToken5678");
      expect(store.list().find((token) => token.name === "claude_oauth")?.hint).toBe("5678");
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("with no agent signed in, the local worker waits quietly instead of failing", async () => {
  const { runLocalWorker } = await import("../src/workers/local.ts");
  const root = mkdtempSync(join(tmpdir(), "factory-local-noagent-"));
  const controller = new AbortController();
  const logs: string[] = [];

  try {
    const running = runLocalWorker({
      dataDir: root,
      databasePath: join(root, "factory.sqlite"),
      apiUrl: "http://127.0.0.1:1",
      signal: controller.signal,
      log: (message) => logs.push(message),
      environment: { PATH: join(root, "empty-bin") } as unknown as NodeJS.ProcessEnv,
      recheckMs: 20,
    });
    await vi.waitFor(() => expect(logs.some((line) => line.startsWith("No agent is ready"))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(logs.join("\n")).toContain("claude is not installed");
    controller.abort();
    await expect(running).resolves.toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a waiting worker with no agent stops as soon as it is asked to drain", async () => {
  const { runLocalWorker } = await import("../src/workers/local.ts");
  const root = mkdtempSync(join(tmpdir(), "factory-local-noagent-"));
  const controller = new AbortController();
  const drain = new AbortController();
  const logs: string[] = [];

  try {
    const running = runLocalWorker({
      dataDir: root,
      databasePath: join(root, "factory.sqlite"),
      apiUrl: "http://127.0.0.1:1",
      signal: controller.signal,
      drain: drain.signal,
      log: (message) => logs.push(message),
      environment: { PATH: join(root, "empty-bin") } as unknown as NodeJS.ProcessEnv,
      recheckMs: 20,
    });
    await vi.waitFor(() => expect(logs.some((line) => line.startsWith("No agent is ready"))).toBe(true));
    drain.abort();
    await expect(running).resolves.toBeUndefined();
  } finally {
    controller.abort();
    rmSync(root, { recursive: true, force: true });
  }
});

test("extra folders for Codex and Copilot come from the environment, and only existing absolute ones count", async () => {
  const { writableDirectories } = await import("../src/workers/local.ts");
  const logged: string[] = [];

  expect(writableDirectories(`${process.cwd()}:relative/path:/no/such/folder::`, (line) => logged.push(line))).toEqual([
    process.cwd(),
  ]);
  expect(logged).toHaveLength(2);
  expect(writableDirectories(undefined, () => {})).toEqual([]);
});
