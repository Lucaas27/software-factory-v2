import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { SupervisedCommandConfiguration } from "../src/agents/runner.ts";
import {
  parseWorkerBootstrapConfig,
  runQualityCheck,
  runVerifier,
  runWorker,
  type WorkerBootstrapConfig,
} from "../src/workers/bootstrap.ts";
import type { WorkerExecutionOptions } from "../src/workers/execution.ts";
import { WorkerExecutionError } from "../src/workers/execution.ts";

const credential = `worker_${"w".repeat(43)}`;
const job = {
  id: "00000000-0000-4000-8000-000000000001",
  repositoryId: "github:example/project",
  title: "Test change",
  description: "Run tests",
  provider: "claude" as const,
  changeType: "chore" as const,
};
const workspace = {
  path: "/var/lib/factory-worker/workspaces/job",
  branch: `jobs/${job.id}-1`,
  commit: "a".repeat(40),
};
const fixtureRoot = join(process.cwd(), "test", "fixtures");
const directories: string[] = [];
const providerEnvironmentNames = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"] as const;
const originalProviderEnvironment = new Map(providerEnvironmentNames.map((name) => [name, process.env[name]]));

async function directory() {
  const path = await mkdtemp(join(fixtureRoot, "worker-bootstrap-"));
  directories.push(path);
  // The worker refuses to start without clean agent HOMEs and an inspectable repository.
  await Promise.all(["claude-home", "verifier-home", "repository"].map((name) => mkdir(join(path, name))));
  execFileSync("git", ["init", "-q", join(path, "repository")], { env: { NODE_ENV: "test", PATH: process.env.PATH } });
  return path;
}

function config(root: string): WorkerBootstrapConfig {
  return parseWorkerBootstrapConfig({
    apiUrl: "https://factory.example",
    credentialFile: join(root, "credential"),
    poll: { minimumDelayMs: 100, maximumDelayMs: 800 },
    environment: { path: "/usr/bin:/bin", tempDirectory: root, lang: "C.UTF-8", timezone: "UTC" },
    repositories: [
      {
        repositoryId: job.repositoryId,
        repositoryPath: join(root, "repository"),
        workspaceRoot: join(root, "workspaces"),
        baseCommit: "a".repeat(40),
      },
    ],
    runners: {
      claude: {
        executable: "/usr/bin/claude",
        args: [],
        home: join(root, "claude-home"),
        timeoutMs: 60_000,
        maxOutputBytes: 2_000_000,
      },
    },
    verification: {
      executable: "/usr/bin/factory-verify",
      args: ["--workspace", "{workspace}", "--base", "{baseCommit}", "--job", "{jobId}"],
      home: join(root, "verifier-home"),
      timeoutMs: 30_000,
      maxOutputBytes: 100_000,
    },
  });
}

afterEach(async () => {
  for (const path of directories.splice(0)) {
    await rm(path, { recursive: true, force: true });
  }
  for (const [name, value] of originalProviderEnvironment) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

test("reports malformed API URLs as config validation errors", async () => {
  const root = await directory();
  const settings = config(root);

  expect(() => parseWorkerBootstrapConfig({ ...settings, apiUrl: "https://[" })).toThrow(
    /Must be a valid http or https origin/,
  );
});

test("polls at a bounded delay, scopes provider auth, and stops before another claim", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  await writeFile(settings.credentialFile, `${credential}\n`, { mode: 0o600 });
  process.env.ANTHROPIC_API_KEY = "ambient-claude-secret";
  const controller = new AbortController();
  const execute = vi.fn(async (_options: WorkerExecutionOptions) => ({ status: "empty" as const }));
  const waits: number[] = [];

  await runWorker(settings, {
    signal: controller.signal,
    execute: execute as unknown as typeof import("../src/workers/execution.ts").executeOneJob,
    random: () => 1,
    agentCredentials: () => ({
      claude: { ANTHROPIC_API_KEY: "claude-only-secret" },
      codex: { OPENAI_API_KEY: "codex-secret" },
    }),
    wait: async (milliseconds, signal) => {
      waits.push(milliseconds);
      signal.throwIfAborted();
      controller.abort();
    },
  });

  expect(execute).toHaveBeenCalledOnce();
  const options = execute.mock.calls[0][0];
  expect(options.repositories.get(job.repositoryId)).toEqual({
    repositoryPath: settings.repositories[0].repositoryPath,
    workspaceRoot: settings.repositories[0].workspaceRoot,
    hooksPath: join(settings.repositories[0].workspaceRoot, ".factory-hooks"),
    baseCommit: settings.repositories[0].baseCommit,
  });
  expect(options.providerCredentials).toEqual({
    claude: { ANTHROPIC_API_KEY: "claude-only-secret" },
    codex: { OPENAI_API_KEY: "codex-secret" },
    copilot: {},
  });
  expect(options.runners?.claude?.env).toMatchObject({
    HOME: settings.runners.claude!.home,
    PATH: settings.environment.path,
  });
  expect(options.runners?.claude?.env).not.toHaveProperty("ANTHROPIC_API_KEY");
  expect(waits).toEqual([100]);
});

test("the execution accepts the environment the worker builds for every agent", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const base = config(root);
  await Promise.all(["codex-home", "copilot-home"].map((name) => mkdir(join(root, name))));
  const settings: WorkerBootstrapConfig = {
    ...base,
    runners: {
      claude: base.runners.claude,
      codex: { ...base.runners.claude!, executable: "/usr/bin/codex", home: join(root, "codex-home") },
      copilot: { ...base.runners.claude!, executable: "/usr/bin/copilot", home: join(root, "copilot-home") },
    },
  };
  await writeFile(settings.credentialFile, `${credential}\n`, { mode: 0o600 });
  const controller = new AbortController();
  const claims: string[][] = [];
  const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    claims.push(JSON.parse(String(init?.body)).providers);
    return Response.json({ lease: null, serverNow: Date.now() });
  });

  // The real execution, not a stand-in: it checks every runner before it asks for a job.
  await runWorker(settings, {
    signal: controller.signal,
    fetch: fetcher as typeof fetch,
    wait: async () => {
      controller.abort();
    },
  });

  expect(claims).toEqual([["claude", "codex", "copilot"]]);
});

test("treats a verified cancellation as a clean shutdown", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  await writeFile(settings.credentialFile, `${credential}\n`, { mode: 0o600 });
  const controller = new AbortController();
  const execute = vi.fn(async () => {
    controller.abort();
    throw new WorkerExecutionError("Worker execution was cancelled");
  });

  await expect(
    runWorker(settings, {
      signal: controller.signal,
      execute: execute as unknown as typeof import("../src/workers/execution.ts").executeOneJob,
    }),
  ).resolves.toBeUndefined();
  expect(execute).toHaveBeenCalledOnce();
});

test("waits for supervised verifier cleanup before a graceful shutdown returns", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  await writeFile(settings.credentialFile, `${credential}\n`, { mode: 0o600 });
  const controller = new AbortController();
  let cleaned = false;
  const stop = vi.fn(async () => {
    cleaned = true;
  });
  const startVerifier = async (_command: SupervisedCommandConfiguration, signal?: AbortSignal) => ({
    completion: new Promise<never>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("Agent operation aborted")), { once: true });
    }),
    stop,
  });
  const execute = vi.fn(async (options: WorkerExecutionOptions) => {
    void options.verify({
      job: {
        ...job,
        workerId: null,
        state: "claimed",
        version: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      workspace,
      signal: controller.signal,
    });
    controller.abort();
    throw new WorkerExecutionError("Worker execution was cancelled");
  });
  const onShutdown = vi.fn(() => expect(cleaned).toBe(true));

  await expect(
    runWorker(settings, {
      signal: controller.signal,
      execute: execute as unknown as typeof import("../src/workers/execution.ts").executeOneJob,
      startVerifier: startVerifier as typeof import("../src/agents/runner.ts").startSupervisedCommand,
      onShutdown,
    }),
  ).resolves.toBeUndefined();

  expect(stop).toHaveBeenCalledOnce();
  expect(onShutdown).toHaveBeenCalledOnce();
});

test("reports a nonsecret execution reason with the claimed job ID", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  await writeFile(settings.credentialFile, `${credential}\n`, { mode: 0o600 });
  const error = new WorkerExecutionError("Report ready failed or was ambiguous");
  const onError = vi.fn();
  const execute = vi.fn(async (options: WorkerExecutionOptions) => {
    await options.fetch!("https://factory.example/api/v1/workers/claim");
    throw error;
  });
  const fetcher = vi.fn(async () =>
    Response.json({
      lease: { job: { id: job.id } },
    }),
  );

  await expect(
    runWorker(settings, {
      signal: new AbortController().signal,
      execute: execute as unknown as typeof import("../src/workers/execution.ts").executeOneJob,
      fetch: fetcher as typeof fetch,
      onError,
    }),
  ).rejects.toBe(error);

  expect(onError).toHaveBeenCalledWith(error, job.id);
  expect(fetcher).toHaveBeenCalledOnce();
});

test("starts the configured verifier with workspace context and no provider credentials", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  const controller = new AbortController();
  let command: SupervisedCommandConfiguration | undefined;
  const start = vi.fn(async (input: SupervisedCommandConfiguration) => {
    command = input;
    return {
      completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }),
      stop: vi.fn(async () => {}),
    };
  });
  const result = await runVerifier(
    settings,
    {
      job: { ...job, workerId: null, state: "claimed", version: 1, createdAt: "2026-01-01T00:00:00.000Z" },
      workspace,
      signal: controller.signal,
    },
    controller.signal,
    start as typeof import("../src/agents/runner.ts").startSupervisedCommand,
  );

  expect(result).toBe(true);
  expect(start).toHaveBeenCalledOnce();
  expect(command).toMatchObject({
    executable: settings.verification.executable,
    args: ["--workspace", workspace.path, "--base", "a".repeat(40), "--job", job.id],
    cwd: workspace.path,
    env: { HOME: settings.verification.home, PATH: settings.environment.path },
  });
  expect(command?.env).not.toHaveProperty("ANTHROPIC_API_KEY");
});

test("uses a nonzero verifier result as a failed verification", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  const start = async () => ({
    completion: Promise.resolve({ code: 1, signal: null, stdout: "", stderr: "" }),
    stop: vi.fn(async () => {}),
  });
  const result = await runVerifier(
    settings,
    {
      job: { ...job, workerId: null, state: "claimed", version: 1, createdAt: "2026-01-01T00:00:00.000Z" },
      workspace,
      signal: new AbortController().signal,
    },
    new AbortController().signal,
    start as unknown as typeof import("../src/agents/runner.ts").startSupervisedCommand,
  );

  expect(result).toBe(false);
});

test("agents get only an explicit environment: nothing ambient from the worker's own process", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  await writeFile(settings.credentialFile, `${credential}\n`, { mode: 0o600 });
  const ambient: Record<string, string> = {
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    GITHUB_TOKEN: "ambient-github-token",
    GH_TOKEN: "ambient-gh-token",
    AWS_SECRET_ACCESS_KEY: "ambient-aws-secret",
    NPM_TOKEN: "ambient-npm-token",
    GIT_ASKPASS: "/usr/bin/ambient-askpass",
    FACTORY_GITHUB_PUBLISH_TOKEN: "publish-only-secret",
    FACTORY_BITBUCKET_PUBLISH_TOKEN: "bitbucket-publish-secret",
    GOOGLE_APPLICATION_CREDENTIALS: "/tmp/adc.json",
  };
  const previous = Object.fromEntries(Object.keys(ambient).map((name) => [name, process.env[name]]));
  Object.assign(process.env, ambient);
  const controller = new AbortController();
  const execute = vi.fn(async (_options: WorkerExecutionOptions) => ({ status: "empty" as const }));
  let githubToken = "publish-only-secret";

  try {
    await runWorker(settings, {
      signal: controller.signal,
      execute: execute as unknown as typeof import("../src/workers/execution.ts").executeOneJob,
      publishTokens: () => ({ github: githubToken, bitbucket: "bitbucket-publish-secret" }),
      wait: async () => controller.abort(),
    });
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }

  const options = execute.mock.calls[0][0];
  const environment = options.runners!.claude!.env;

  const allowed = [
    "CLAUDE_CONFIG_DIR",
    "HOME",
    "LANG",
    "LC_ALL",
    "NO_COLOR",
    "PATH",
    "TEMP",
    "TERM",
    "TMP",
    "TMPDIR",
    "TZ",
  ];

  expect(Object.keys(environment).filter((name) => !allowed.includes(name))).toEqual([]);
  expect(environment.HOME).toBe(settings.runners.claude!.home);
  // Claude's sign-in folder sits inside its own HOME, apart from the person's own login.
  expect(environment.CLAUDE_CONFIG_DIR).toBe(`${settings.runners.claude!.home}/.claude`);
  expect(JSON.stringify(options.runners)).not.toMatch(/ambient|publish-only|bitbucket-publish/);
  expect(JSON.stringify(options.providerCredentials)).not.toMatch(/ambient|publish/);
  // The worker keeps the publishing tokens for itself.
  expect(options.publish?.tokens).toEqual({
    github: "publish-only-secret",
    bitbucket: "bitbucket-publish-secret",
  });
  // Signing in again while a job runs replaces the token; the job is delivered with the new one.
  githubToken = "publish-only-secret-new";
  expect(options.publish?.tokens.github).toBe("publish-only-secret-new");
});

test("the worker refuses to start when an agent HOME holds logins or a repository holds credentials", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  await writeFile(settings.credentialFile, `${credential}\n`, { mode: 0o600 });
  await mkdir(join(settings.runners.claude!.home, ".ssh"));
  execFileSync("git", ["config", "credential.helper", "store"], {
    cwd: settings.repositories[0].repositoryPath,
    env: { NODE_ENV: "test", PATH: process.env.PATH },
  });
  const execute = vi.fn();

  await expect(
    runWorker(settings, {
      signal: new AbortController().signal,
      execute: execute as unknown as typeof import("../src/workers/execution.ts").executeOneJob,
    }),
  ).rejects.toThrow(/The claude agent HOME contains \.ssh[\s\S]*credential\.helper/);
  expect(execute).not.toHaveBeenCalled();
});

test("runs a quality check with sh in the checkout, with job variables and no provider credentials", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  const controller = new AbortController();
  let command: SupervisedCommandConfiguration | undefined;
  const start = vi.fn(async (input: SupervisedCommandConfiguration) => {
    command = input;
    return {
      completion: Promise.resolve({ code: 2, signal: null, stdout: "1 test failed", stderr: "boom" }),
      stop: vi.fn(async () => {}),
    };
  });
  const result = await runQualityCheck(
    settings,
    {
      command: "npm test",
      workspace,
      environment: { API_URL: "https://api.example" },
      signal: controller.signal,
    },
    start as typeof import("../src/agents/runner.ts").startSupervisedCommand,
    credential,
  );

  expect(result).toEqual({ passed: false, output: "1 test failed\nboom" });
  expect(command).toMatchObject({
    executable: "/bin/sh",
    args: ["-c", "npm test"],
    cwd: workspace.path,
    env: { HOME: settings.verification.home, PATH: settings.environment.path, API_URL: "https://api.example", CI: "1" },
  });
  expect(command?.env).not.toHaveProperty("ANTHROPIC_API_KEY");

  const leaked = await runQualityCheck(
    settings,
    {
      command: `echo ${credential}`,
      workspace,
      environment: {},
      signal: controller.signal,
    },
    start as typeof import("../src/agents/runner.ts").startSupervisedCommand,
    credential,
  );
  expect(leaked.passed).toBe(false);
  expect(start).toHaveBeenCalledOnce();
});

test("commits as the identity read for the job, falling back to the configured one", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = { ...config(root), commitIdentity: { name: "Configured", email: "configured@example.com" } };
  await writeFile(settings.credentialFile, `${credential}\n`, { mode: 0o600 });
  const seen: Array<{ name: string; email: string } | undefined> = [];

  for (const identity of [{ name: "Lucas", email: "lucas@users.noreply.github.com" }, undefined]) {
    const controller = new AbortController();
    const execute = vi.fn(async (_options: WorkerExecutionOptions) => ({ status: "empty" as const }));

    await runWorker(settings, {
      signal: controller.signal,
      execute: execute as unknown as typeof import("../src/workers/execution.ts").executeOneJob,
      commitIdentity: () => identity,
      wait: async () => controller.abort(),
    });
    seen.push(execute.mock.calls[0][0].commitIdentity);
  }

  expect(seen).toEqual([{ name: "Lucas", email: "lucas@users.noreply.github.com" }, settings.commitIdentity]);
});

test("draining finishes the running job and claims no other, without stopping the job", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  await writeFile(settings.credentialFile, `${credential}\n`, { mode: 0o600 });
  const controller = new AbortController();
  const drain = new AbortController();
  const execute = vi.fn(async (_options: WorkerExecutionOptions) => {
    drain.abort();

    return { status: "ready" as const, jobId: job.id };
  });

  await runWorker(settings, {
    signal: controller.signal,
    drain: drain.signal,
    execute: execute as unknown as typeof import("../src/workers/execution.ts").executeOneJob,
    wait: async () => {},
  });

  expect(execute).toHaveBeenCalledOnce();
  expect(controller.signal.aborted).toBe(false);
  expect(execute.mock.calls[0][0].signal?.aborted).toBeFalsy();
});

test("a drain that starts while the worker waits for work ends the wait at once", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  await writeFile(settings.credentialFile, `${credential}\n`, { mode: 0o600 });
  const controller = new AbortController();
  const drain = new AbortController();
  const execute = vi.fn(async (_options: WorkerExecutionOptions) => ({ status: "empty" as const }));
  let waitedOn: AbortSignal | undefined;

  await runWorker(settings, {
    signal: controller.signal,
    drain: drain.signal,
    execute: execute as unknown as typeof import("../src/workers/execution.ts").executeOneJob,
    wait: async (_milliseconds, signal) => {
      waitedOn = signal;
      drain.abort();
    },
  });

  expect(execute).toHaveBeenCalledOnce();
  expect(waitedOn?.aborted).toBe(true);
  expect(controller.signal.aborted).toBe(false);
});

test("cleans up after a job that failed, and takes no more jobs when it cannot", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = await directory();
  const settings = config(root);
  await writeFile(settings.credentialFile, `${credential}\n`, { mode: 0o600 });
  const finished = vi.fn(async () => {
    throw new Error("could not clean the slot");
  });
  const execute = vi.fn(async () => ({ status: "failed" as const, jobId: job.id }));

  await expect(
    runWorker(settings, {
      signal: new AbortController().signal,
      execute: execute as unknown as typeof import("../src/workers/execution.ts").executeOneJob,
      slot: { claimed: async () => {}, finished },
    }),
  ).rejects.toThrow("could not clean the slot");
  expect(finished).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledTimes(1);
});
