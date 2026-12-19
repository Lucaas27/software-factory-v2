import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { plainWriting } from "../src/agents/plain-writing.ts";
import type { AgentRun, RunnerConfiguration } from "../src/agents/runner.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";

const credential = `worker_${"a".repeat(43)}`;
const jobId = randomUUID();
const attemptId = randomUUID();
const job = {
  id: jobId,
  repositoryId: "github:owner/repo",
  title: "Implement",
  description: "Changes",
  provider: "claude" as const,
  workerId: null,
  changeType: "feat" as const,
  state: "claimed" as const,
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
};
const workspace = { path: "/workspace/job", branch: "jobs/test", commit: "a".repeat(40) };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

function fixture(leaseExtras: Record<string, unknown> = {}) {
  let serverNow = 10_000_000;
  const calls: { action: string; body: Record<string, unknown> }[] = [];
  const handler = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const action = String(input).split("/").pop()!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ action, body });
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential}`);
    if (action === "claim")
      return Response.json({
        lease: { attemptId, generation: 3, expiresAt: serverNow + 9_000, job, ...leaseExtras },
        serverNow,
      });
    if (action === "heartbeat") return Response.json({ expiresAt: serverNow + 9_000, serverNow });
    return Response.json({ job: { id: jobId, state: body.state } });
  });
  const completion = deferred<{ sessionId: string; stdout: string; stderr: string }>();
  const stop = vi.fn(async () => {
    completion.reject(new Error("stopped"));
  });
  const start = vi.fn(
    async (_config: RunnerConfiguration, _prompt: string, _signal: AbortSignal): Promise<AgentRun> => ({
      completion: completion.promise,
      stop,
    }),
  );
  const createWorkspace = vi.fn(async () => workspace);
  const verify = vi.fn(async () => true);
  const options: WorkerExecutionOptions = {
    apiUrl: "https://factory.example",
    credential,
    repositories: new Map([
      [job.repositoryId, { repositoryPath: "/repo", workspaceRoot: "/workspace", baseCommit: "a".repeat(40) }],
    ]),
    runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
    supportedProviders: ["claude"],
    platform: "linux",
    fetch: handler as typeof fetch,
    start,
    createWorkspace,
    verify,
    clock: { now: () => performance.now(), setTimeout, clearTimeout },
    safetyMarginMs: 1_000,
    httpTimeoutMs: 1_000,
    listCommits: async () => [],
    inspectRepositoryConfig: async () => [],
  };
  return {
    options,
    calls,
    handler,
    start,
    stop,
    completion,
    createWorkspace,
    verify,
    setServerNow: (value: number) => {
      serverNow = value;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

test("the worker logs what it picks up and each step, so its container log shows progress", async () => {
  const f = fixture();
  const lines: string[] = [];
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await executeOneJob({ ...f.options, log: (line) => lines.push(line) });
  const short = jobId.slice(0, 8);

  expect(lines[0]).toContain(`Job ${short}: picked up`);
  expect(lines).toContain(`Job ${short}: claude is running.`);
  expect(lines.join("\n")).toMatch(new RegExp(`Job ${short}: claude finished after \\d+s\\.`));
  expect(lines).toContain(`Job ${short}: verifying.`);
  expect(lines).toContain(`Job ${short}: ready.`);
});

test("runs and verifies in a generation-specific workspace while heartbeating", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const verification = deferred<boolean>();
  f.options.verify = vi.fn(() => verification.promise);
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  expect(f.calls[0].body.providers).toEqual(["claude"]);
  expect(f.createWorkspace).toHaveBeenCalledWith(
    { repositoryPath: "/repo", workspaceRoot: "/workspace" },
    { jobId: `${jobId}-3`, branch: `feat/implement-${jobId.replace(/-/g, "").slice(0, 8)}-3`, commit: "a".repeat(40) },
  );
  expect(f.start.mock.calls[0][0]).toMatchObject({
    cwd: workspace.path,
    env: { PATH: "/bin" },
  });
  // With NODE_ENV=production a job's `npm ci` leaves out development tools, so its checks cannot run.
  expect((f.start.mock.calls[0][0] as RunnerConfiguration).env).not.toHaveProperty("NODE_ENV");
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await vi.waitFor(() => expect(f.options.verify).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(3_000);
  expect(f.calls.some((call) => call.action === "heartbeat")).toBe(true);
  verification.resolve(true);
  await expect(result).resolves.toMatchObject({ status: "ready", jobId, workspace });
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual([
    "working",
    "verifying",
    "ready",
  ]);
});

test("rejects unsafe configuration before claiming", async () => {
  const f = fixture();
  f.options.platform = "win32";
  await expect(executeOneJob(f.options)).rejects.toThrow("supervision");
  f.options.platform = "linux";
  f.options.verify = undefined as unknown as WorkerExecutionOptions["verify"];
  await expect(executeOneJob(f.options)).rejects.toThrow("verifier");
  f.options.verify = f.verify;
  f.options.runner!.env = { WORKER_TOKEN: credential };
  await expect(executeOneJob(f.options)).rejects.toThrow("environment");
  // A sign-in folder must be an absolute path, like HOME.
  f.options.runner!.env = { PATH: "/bin", CLAUDE_CONFIG_DIR: "relative/.claude" };
  await expect(executeOneJob(f.options)).rejects.toThrow("absolute");
  expect(f.handler).not.toHaveBeenCalled();
});

test("stops the owned process and never reports completion after heartbeat loss", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const original = f.options.fetch!;
  f.options.fetch = vi.fn((input, init) =>
    String(input).endsWith("/heartbeat") ? Promise.resolve(new Response(null, { status: 409 })) : original(input, init),
  ) as typeof fetch;
  const result = executeOneJob(f.options);
  const outcome = expect(result).rejects.toThrow("heartbeat");
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(3_000);
  await outcome;
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual(["working"]);
  expect(f.verify).not.toHaveBeenCalled();
});

test("an ambiguous report is not retried or followed by another report", async () => {
  const f = fixture();
  const original = f.options.fetch!;
  f.options.fetch = vi.fn((input, init) =>
    String(input).endsWith("/report") ? Promise.reject(new Error("connection reset")) : original(input, init),
  ) as typeof fetch;
  await expect(executeOneJob(f.options)).rejects.toThrow("Report working failed or was ambiguous");
  expect(f.options.fetch).toHaveBeenCalledTimes(2);
  expect(f.start).not.toHaveBeenCalled();
});

const unreachable = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });

test.each([
  ["refuses the connection", () => Promise.reject(unreachable("ECONNREFUSED"))],
  ["has no address yet", () => Promise.reject(unreachable("ENOTFOUND"))],
  ["answers 502", () => Promise.resolve(new Response("", { status: 502 }))],
])("a report is sent again while the dashboard %s, so a restart does not lose it", async (_name, down) => {
  const f = fixture();
  const original = f.options.fetch!;
  let failures = 1;
  f.options.fetch = vi.fn((input, init) =>
    String(input).endsWith("/report") && JSON.parse(String(init?.body)).state === "ready" && failures-- > 0
      ? down()
      : original(input, init),
  ) as typeof fetch;
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });

  await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });
  expect(failures).toBe(-1);
});

test("a negative verifier reports failed, never ready", async () => {
  const f = fixture();
  f.options.verify = async () => false;
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await expect(result).resolves.toMatchObject({ status: "failed" });
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual([
    "working",
    "verifying",
    "failed",
  ]);
});

test("the agent gets the commit rules, the commit hook and the author identity", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.options.commitIdentity = { name: "Dana", email: "dana@example.com" };
  f.options.repositories = new Map([
    [
      job.repositoryId,
      {
        repositoryPath: "/repo",
        workspaceRoot: "/workspace",
        baseCommit: "a".repeat(40),
        hooksPath: "/workspace/.factory-hooks",
      },
    ],
  ]);
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  const config = f.start.mock.calls[0][0];

  expect(f.start.mock.calls[0][1]).toContain('"feat" change');
  expect(f.start.mock.calls[0][1]).toContain("Conventional Commit");
  expect(config.env).toMatchObject({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/workspace/.factory-hooks",
    GIT_AUTHOR_EMAIL: "dana@example.com",
    GIT_COMMITTER_NAME: "Dana",
  });
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await result;
});

test("commits that break the rules fail the job before verification", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.options.listCommits = async () => [
    { sha: "b".repeat(40), message: "Did some work" },
    { sha: "c".repeat(40), message: "feat: fine\n\nCo-Authored-By: Claude <noreply@anthropic.com>" },
  ];
  const result = executeOneJob(f.options);
  const outcome = expect(result).rejects.toThrow("commit rules");
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await outcome;

  expect(f.verify).not.toHaveBeenCalled();
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual([
    "working",
    "failed",
  ]);
});

const registered = { provider: "github", owner: "acme", name: "app", defaultBranch: "main" };
const delivered = {
  status: "pull_request_open" as const,
  branch: "feat/implement-x",
  headSha: null,
  pullRequestUrl: "https://github.com/acme/app/pull/1",
  pullRequestNumber: 1,
  detail: "Pull request opened.",
};

test("a verified job is delivered under the policy it was claimed with, and the report carries the result", async () => {
  const f = fixture({ deliveryMode: "open_pr", repository: registered });
  const deliver = vi.fn(async () => delivered);
  f.options.deliver = deliver;
  f.options.publish = { tokens: { github: "gh-token" } };
  f.options.repositories = new Map([
    [
      job.repositoryId,
      {
        repositoryPath: "/repo",
        workspaceRoot: "/workspace",
        baseCommit: "a".repeat(40),
        hooksPath: "/workspace/.factory-hooks",
      },
    ],
  ]);
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await expect(result).resolves.toMatchObject({ status: "ready" });

  expect(deliver).toHaveBeenCalledWith(
    expect.objectContaining({
      mode: "open_pr",
      token: "gh-token",
      askpass: "/workspace/.factory-hooks/askpass",
      generation: 3,
      target: { provider: "github", owner: "acme", name: "app", defaultBranch: "main" },
    }),
  );
  const reports = f.calls.filter((call) => call.action === "report");
  expect(reports.map((call) => call.body.state)).toEqual(["working", "verifying", "ready"]);
  expect(reports[2].body.delivery).toEqual(delivered);
});

test("manual policy, a failed verifier and a missing token never push; the work is still reported ready", async () => {
  const manual = fixture();
  manual.options.deliver = vi.fn(async () => delivered);
  const first = executeOneJob(manual.options);
  await vi.waitFor(() => expect(manual.start).toHaveBeenCalled());
  manual.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await first;
  expect(manual.options.deliver).not.toHaveBeenCalled();
  expect(manual.calls.at(-1)!.body.delivery).toBeUndefined();

  const failing = fixture({ deliveryMode: "open_pr", repository: registered });
  failing.options.deliver = vi.fn(async () => delivered);
  failing.options.publish = { tokens: { github: "gh-token" } };
  failing.options.verify = async () => false;
  const second = executeOneJob(failing.options);
  await vi.waitFor(() => expect(failing.start).toHaveBeenCalled());
  failing.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await second;
  expect(failing.options.deliver).not.toHaveBeenCalled();

  const noToken = fixture({ deliveryMode: "open_pr", repository: registered });
  noToken.options.deliver = vi.fn(async () => delivered);
  const third = executeOneJob(noToken.options);
  await vi.waitFor(() => expect(noToken.start).toHaveBeenCalled());
  noToken.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await expect(third).resolves.toMatchObject({ status: "ready" });
  expect(noToken.options.deliver).not.toHaveBeenCalled();
  expect(noToken.calls.at(-1)!.body).toMatchObject({
    state: "ready",
    delivery: { status: "failed", detail: expect.stringContaining("no publishing token") },
  });
});

test("a repository config that carries credentials stops the job before any agent starts", async () => {
  const f = fixture();
  f.options.inspectRepositoryConfig = async () => ["credential.helper", "url.https://evil/.insteadof"];
  const result = executeOneJob(f.options);

  await expect(result).rejects.toThrow("credential.helper, url.https://evil/.insteadof");
  expect(f.start).not.toHaveBeenCalled();
  expect(f.createWorkspace).not.toHaveBeenCalled();
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual(["failed"]);
});

test("a job whose agent changed nothing says so, with the agent's closing message", async () => {
  const f = fixture({ environment: { CLOUDFLARE_ACCOUNT_ID: "account-id-value" } });
  f.options.verify = async () => false;
  f.options.isUnchanged = async () => true;
  f.options.providerCredentials = { claude: { CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-secret" } };
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  // The second value sits where the message used to be cut in two, which let it through unmasked.
  const reply = `Editing was blocked.\n\nToken claude-oauth-secret. ${"word ".repeat(65)}account-id-value ${"word ".repeat(200)}`;
  f.completion.resolve({ sessionId: randomUUID(), stdout: JSON.stringify({ result: reply }), stderr: "" });
  await expect(result).resolves.toMatchObject({ status: "failed" });

  const notes = f.calls.flatMap((call) => (call.body.notes as { worker?: string[] } | undefined)?.worker ?? []);
  const said = notes.filter((note) => note.startsWith("The agent said") || note.startsWith("…"));
  // One note with the agent's own line breaks, not several pieces.
  expect(said).toEqual([
    `The agent said: Editing was blocked.\n\nToken ••••. ${"word ".repeat(65)}•••• ${"word ".repeat(200)}`.trim(),
  ]);
  expect(notes).toContain("The agent changed nothing, so there is nothing to review.");
  expect(notes).not.toContain("The checks did not pass.");
});

test("work done outside the repository waits for review instead of failing", async () => {
  const f = fixture({ environment: { SUPABASE_ACCESS_TOKEN: "supabase-token-value" } });
  const root = mkdtempSync(join(tmpdir(), "outcome-"));
  f.options.createWorkspace = vi.fn(async () => ({ ...workspace, path: join(root, "job") }));
  f.options.verify = async () => false;
  f.options.isUnchanged = async () => true;
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  const [config, prompt] = f.start.mock.calls[0];
  expect(prompt).toContain("FACTORY_OUTCOME_FILE");
  expect(prompt).toContain(plainWriting);
  const rest = "Checked every column. ".repeat(60).trim();
  writeFileSync(
    config.env.FACTORY_OUTCOME_FILE!,
    `Created the spots table with supabase-token-value and read it back.\n${rest}`,
  );
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await expect(result).resolves.toMatchObject({ status: "ready" });

  const final = f.calls.find((call) => call.action === "report" && call.body.state === "ready");
  expect(final?.body.delivery).toEqual({
    status: "no_changes",
    branch: workspace.branch,
    headSha: null,
    pullRequestUrl: null,
    pullRequestNumber: null,
    detail: `Done outside the repository: Created the spots table with •••• and read it back.\n${rest}`,
  });
  // The report is shown once, under Delivery, and not repeated as a shortened note.
  expect(JSON.stringify(f.calls.map((call) => call.body.notes))).not.toContain("spots table");
  rmSync(root, { recursive: true, force: true });
});

test("a job that fails before the agent starts reports why", async () => {
  const f = fixture();
  f.options.repositories = new Map();
  f.options.resolveRepository = async () => {
    throw new Error(`Could not download owner/repo.\nfatal: details ${credential}`);
  };

  await expect(executeOneJob(f.options)).rejects.toThrow("Could not download owner/repo.");
  const failed = f.calls.find((call) => call.action === "report" && call.body.state === "failed");
  // Only the first line is sent, so command output after it never reaches the job.
  expect(failed?.body.notes).toEqual({ worker: ["The job failed: Could not download owner/repo."] });
});

test("selects only the job provider's runner and scoped credentials", async () => {
  const f = fixture();
  f.options.runner = undefined;
  f.options.supportedProviders = undefined;
  f.options.runners = {
    claude: {
      executable: "claude",
      env: { HOME: "/isolated", CLAUDE_CONFIG_DIR: "/isolated/.claude", PATH: "/bin" },
      timeoutMs: 1000,
      maxOutputBytes: 1000,
    },
    codex: { executable: "codex", env: { PATH: "/bin" }, timeoutMs: 1000, maxOutputBytes: 1000 },
  };
  f.options.providerCredentials = {
    claude: { ANTHROPIC_API_KEY: "claude-secret" },
    codex: { OPENAI_API_KEY: "codex-secret" },
  };
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  expect(f.calls[0].body.providers).toEqual(["claude", "codex"]);
  expect(f.start.mock.calls[0][0]).toMatchObject({
    executable: "claude",
    env: { HOME: "/isolated", CLAUDE_CONFIG_DIR: "/isolated/.claude", ANTHROPIC_API_KEY: "claude-secret" },
  });
  expect(f.start.mock.calls[0][0].env.OPENAI_API_KEY).toBeUndefined();
  expect(JSON.stringify(f.start.mock.calls)).not.toContain(credential);
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await expect(result).resolves.toMatchObject({ status: "ready" });
});

test("fails the claim if no runner exists for its provider", async () => {
  const f = fixture();
  f.options.runners = { codex: f.options.runner! };
  f.options.runner = undefined;
  f.options.supportedProviders = undefined;
  await expect(executeOneJob(f.options)).rejects.toThrow("unsupported job provider");
  expect(f.calls[0].body.providers).toEqual(["codex"]);
  expect(f.start).not.toHaveBeenCalled();
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual(["failed"]);
});

test("generic runners require explicit support, and restricted claims only send the requested subset", async () => {
  const f = fixture();
  f.options.supportedProviders = undefined;
  await expect(executeOneJob(f.options)).rejects.toThrow("supported provider list");
  expect(f.handler).not.toHaveBeenCalled();

  f.options.runners = { claude: f.options.runner!, codex: f.options.runner! };
  f.options.supportedProviders = ["claude"];
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  expect(f.calls[0].body.providers).toEqual(["claude"]);
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await expect(result).resolves.toMatchObject({ status: "ready" });
});

test("rejects duplicate or unmapped supported providers before claiming", async () => {
  const f = fixture();
  f.options.supportedProviders = ["claude", "claude"];
  await expect(executeOneJob(f.options)).rejects.toThrow("supported provider list");
  f.options.runner = undefined;
  f.options.runners = { claude: { executable: "claude", env: {}, timeoutMs: 1000, maxOutputBytes: 1000 } };
  f.options.supportedProviders = ["codex"];
  await expect(executeOneJob(f.options)).rejects.toThrow("supported provider list");
  expect(f.handler).not.toHaveBeenCalled();
});

test("rejects general SCM tokens, worker credentials, and non-origin URLs before claiming", async () => {
  const f = fixture();
  f.options.providerCredentials = { copilot: { GITHUB_TOKEN: "broad-token" } };
  await expect(executeOneJob(f.options)).rejects.toThrow("credential");
  f.options.providerCredentials = { claude: { ANTHROPIC_API_KEY: credential } };
  await expect(executeOneJob(f.options)).rejects.toThrow("credential");
  f.options.providerCredentials = undefined;
  f.options.apiUrl = "https://factory.example/path";
  await expect(executeOneJob(f.options)).rejects.toThrow("origin");
  expect(f.handler).not.toHaveBeenCalled();
});

test("a delayed claim cannot extend the safety deadline using local wall time", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const original = f.options.fetch!;
  f.options.httpTimeoutMs = 10_000;
  f.options.fetch = vi.fn(async (input, init) => {
    if (String(input).endsWith("/claim")) await new Promise((resolve) => setTimeout(resolve, 8_500));
    return original(input, init);
  }) as typeof fetch;
  const result = executeOneJob(f.options);
  const outcome = expect(result).rejects.toThrow("safe remaining lifetime");
  await vi.advanceTimersByTimeAsync(8_500);
  await outcome;
  expect(f.start).not.toHaveBeenCalled();
  expect(f.createWorkspace).not.toHaveBeenCalled();
});

test("aborts pending startup on lease loss without reporting completion", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const original = f.options.fetch!;
  f.options.fetch = vi.fn((input, init) =>
    String(input).endsWith("/heartbeat") ? Promise.resolve(new Response(null, { status: 409 })) : original(input, init),
  ) as typeof fetch;
  const pending = deferred<AgentRun>();
  const start = vi.fn((_config, _prompt, signal: AbortSignal) => {
    signal.addEventListener("abort", () => pending.reject(new Error("startup aborted")));
    return pending.promise;
  });
  f.options.start = start;
  const result = executeOneJob(f.options);
  const outcome = expect(result).rejects.toThrow("process cleanup must be confirmed");
  await vi.waitFor(() => expect(start).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(3_000);
  await outcome;
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual(["working"]);
});

test("shutdown stops an active run without reporting a terminal state", async () => {
  const f = fixture();
  const controller = new AbortController();
  f.options.signal = controller.signal;
  const result = executeOneJob(f.options);
  const outcome = expect(result).rejects.toThrow("cancelled");
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  controller.abort();
  await outcome;
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual(["working"]);
});

test("a hung heartbeat times out and stops execution", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const original = f.options.fetch!;
  f.options.fetch = vi.fn((input, init) =>
    String(input).endsWith("/heartbeat") ? new Promise<Response>(() => {}) : original(input, init),
  ) as typeof fetch;
  const result = executeOneJob(f.options);
  const outcome = expect(result).rejects.toThrow("heartbeat");
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(4_000);
  await outcome;
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual(["working"]);
});

test("lease loss aborts verification and waits for verifier cleanup", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const original = f.options.fetch!;
  f.options.fetch = vi.fn((input, init) =>
    String(input).endsWith("/heartbeat") ? Promise.resolve(new Response(null, { status: 409 })) : original(input, init),
  ) as typeof fetch;
  const verification = deferred<boolean>();
  let verifierSignal!: AbortSignal;
  f.options.verify = vi.fn(({ signal }) => {
    verifierSignal = signal;
    return verification.promise;
  });
  let finished = false;
  const result = executeOneJob(f.options).finally(() => {
    finished = true;
  });
  const outcome = expect(result).rejects.toThrow("heartbeat");
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await vi.waitFor(() => expect(f.options.verify).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(3_000);
  expect(verifierSignal.aborted).toBe(true);
  expect(finished).toBe(false);
  verification.resolve(false);
  await outcome;
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual([
    "working",
    "verifying",
  ]);
});

test("failure to confirm process termination is surfaced and not reported as completed", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const original = f.options.fetch!;
  f.options.fetch = vi.fn((input, init) =>
    String(input).endsWith("/heartbeat") ? Promise.resolve(new Response(null, { status: 409 })) : original(input, init),
  ) as typeof fetch;
  f.stop.mockImplementation(async () => {
    throw new Error("cannot stop process group");
  });
  const result = executeOneJob(f.options);
  const outcome = expect(result).rejects.toThrow("stop could not be verified");
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(3_000);
  await outcome;
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual(["working"]);
});

test("a dashboard that is down for a few seconds does not cost the job its lease", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const original = f.options.fetch!;
  let refused = 0;
  f.options.fetch = vi.fn((input, init) => {
    if (String(input).endsWith("/heartbeat") && refused < 2) {
      refused += 1;

      return Promise.reject(new TypeError("fetch failed"));
    }

    return original(input, init);
  }) as typeof fetch;
  const verification = deferred<boolean>();
  f.options.verify = vi.fn(() => verification.promise);
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await vi.waitFor(() => expect(f.options.verify).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(6_000);
  expect(refused).toBe(2);
  expect(f.stop).not.toHaveBeenCalled();
  verification.resolve(true);
  await expect(result).resolves.toMatchObject({ status: "ready", jobId });
});

test("a dashboard that stays down past the lease still ends the job", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const original = f.options.fetch!;
  f.options.fetch = vi.fn((input, init) =>
    String(input).endsWith("/heartbeat") ? Promise.reject(new TypeError("fetch failed")) : original(input, init),
  ) as typeof fetch;
  const result = executeOneJob(f.options);
  const outcome = expect(result).rejects.toThrow();
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(10_000);
  await outcome;
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.calls.filter((call) => call.action === "report").map((call) => call.body.state)).toEqual(["working"]);
});

const mcp = { pass: `${attemptId}.job-pass-signature`, servers: ["supabase"] };

/** A job with connections, run in a real folder so the files the agent is given can be read. */
function connected(extras: Record<string, unknown> = { mcp }) {
  const f = fixture(extras);
  const root = mkdtempSync(join(tmpdir(), "connections-"));
  f.options.createWorkspace = vi.fn(async () => ({ ...workspace, path: join(root, "job") }));
  f.options.isUnchanged = async () => false;
  f.options.gatewayUrl = "http://gateway:3100";
  return { ...f, root, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("a job with connections is given the gateway and its pass in a file only it reads", async () => {
  const f = connected();
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  const [config, prompt] = f.start.mock.calls[0];

  expect(config.mcp?.servers).toEqual(["supabase"]);
  expect(JSON.parse(readFileSync(config.mcp!.configFile!, "utf8"))).toEqual({
    mcpServers: {
      supabase: {
        type: "http",
        url: "http://gateway:3100/mcp/supabase",
        headers: { Authorization: `Bearer ${mcp.pass}` },
      },
    },
  });
  expect(statSync(config.mcp!.configFile!).mode & 0o777).toBe(0o600);
  expect(prompt).toContain("Change something there only when the task asks for it.");
  expect(prompt).not.toContain(mcp.pass);
  expect(JSON.stringify(config.env)).not.toContain(mcp.pass);

  writeFileSync(config.env.FACTORY_PROGRESS_FILE!, `The pass is ${mcp.pass}\n`);
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await expect(result).resolves.toMatchObject({ status: "ready" });
  const sent = JSON.stringify(f.calls.map((call) => call.body));
  expect(sent).toContain("The pass is ••••");
  expect(sent).not.toContain(mcp.pass);
  f.done();
});

test.each([
  ["codex", undefined],
  ["copilot", ["*"]],
] as const)("a %s job with connections is given them in the form it reads", async (provider, tools) => {
  const f = connected({ mcp, job: { ...job, provider } });
  f.options.runners = { [provider]: f.options.runner! };
  f.options.supportedProviders = [provider];
  f.options.gitDirectories = async () => [];
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await executeOneJob(f.options);
  const [config, prompt] = f.start.mock.calls[0]!;

  expect(config.mcp).toMatchObject({ servers: ["supabase"], gatewayUrl: "http://gateway:3100" });
  expect(prompt).toContain("through the factory: supabase.");
  expect(prompt).not.toContain(mcp.pass);

  if (tools) {
    expect(JSON.parse(readFileSync(config.mcp!.configFile!, "utf8")).mcpServers.supabase).toEqual({
      type: "http",
      url: "http://gateway:3100/mcp/supabase",
      headers: { Authorization: `Bearer ${mcp.pass}` },
      tools,
    });
    expect(JSON.stringify(config.env)).not.toContain(mcp.pass);
  } else {
    // Codex reads the pass from its environment, so no file holds it.
    expect(config.mcp!.configFile).toBeUndefined();
    expect(config.env.FACTORY_GATEWAY_PASS).toBe(mcp.pass);
  }
  f.done();
});

test("a resumed run keeps the connections", async () => {
  const f = connected({
    mcp,
    repository: { provider: "github", owner: "owner", name: "repo", defaultBranch: "main", checks: ["npm test"] },
  });
  let checks = 0;
  f.options.runCheck = async () => ({ passed: checks++ > 0, output: "one failing test" });
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await executeOneJob(f.options);

  expect(f.start).toHaveBeenCalledTimes(2);
  expect(f.start.mock.calls[1]![0].mcp?.servers).toEqual(["supabase"]);
  expect(f.start.mock.calls[1]![0].mcp).toEqual(f.start.mock.calls[0]![0].mcp);
  f.done();
});

test.each([
  ["the lease has no connections", {}, "http://gateway:3100"],
  ["the worker has no gateway", { mcp }, undefined],
])("no connection is set up when %s", async (_why, extras, gatewayUrl) => {
  const f = connected(extras);
  f.options.gatewayUrl = gatewayUrl;
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await executeOneJob(f.options);
  const [config, prompt] = f.start.mock.calls[0]!;

  expect(config.mcp).toBeUndefined();
  expect(prompt).not.toContain("through the factory:");
  f.done();
});

test("a question answered from a connection, with no change to the files, waits for review", async () => {
  const f = connected();
  f.options.verify = async () => false;
  f.options.isUnchanged = async () => true;
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  const [config, prompt] = f.start.mock.calls[0];

  expect(prompt).toContain("only asks for information");
  writeFileSync(config.env.FACTORY_OUTCOME_FILE!, "The public schema has no tables.");
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });

  await expect(result).resolves.toMatchObject({ status: "ready" });
  const final = f.calls.find((call) => call.action === "report" && call.body.state === "ready");
  expect(final?.body.delivery).toMatchObject({
    status: "no_changes",
    detail: "Done outside the repository: The public schema has no tables.",
  });
  f.done();
});

test("a job without connections is not told to report answers", async () => {
  const f = connected({});
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await executeOneJob(f.options);

  expect(f.start.mock.calls[0]![1]).not.toContain("only asks for information");
  f.done();
});

const proxy = { pass: `${attemptId}.proxy-pass-signature`, certificate: "FACTORY CERTIFICATE\n" };

function protectedRun(provider: "claude" | "codex" | "copilot" = "claude", extras: Record<string, unknown> = {}) {
  const f = connected({
    proxy,
    environment: { CLOUDFLARE_API_TOKEN: "stand-in-value-000" },
    job: { ...job, provider },
    repository: { provider: "github", owner: "owner", name: "repo", defaultBranch: "main", checks: ["npm test"] },
    ...extras,
  });
  const systemCertificates = join(f.root, "system.pem");
  writeFileSync(systemCertificates, "SYSTEM CERTIFICATES\n");
  f.options.runners = { [provider]: f.options.runner! };
  f.options.supportedProviders = [provider];
  f.options.gitDirectories = async () => [];
  f.options.proxyUrl = "http://gateway:3101";
  f.options.systemCertificates = systemCertificates;
  const runCheck = vi.fn(async () => ({ passed: true, output: "" }));
  f.options.runCheck = runCheck;
  return { ...f, runCheck };
}

test.each([
  ["claude", ".anthropic.com"],
  ["codex", ".openai.com"],
  ["copilot", ".githubcopilot.com"],
] as const)("a %s agent and its checks are sent through the proxy", async (provider, modelHost) => {
  const f = protectedRun(provider);
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await executeOneJob(f.options);
  const env = f.start.mock.calls[0]![0].env;
  const url = `http://job:${proxy.pass}@gateway:3101`;

  expect(env.HTTPS_PROXY).toBe(url);
  expect(env.https_proxy).toBe(url);
  expect(env.NO_PROXY).toContain(modelHost);
  expect(env.NO_PROXY!.split(",")).toContain("gateway");
  expect(env.CLOUDFLARE_API_TOKEN).toBe("stand-in-value-000");
  expect(readFileSync(env.NODE_EXTRA_CA_CERTS!, "utf8")).toBe(proxy.certificate);
  expect(readFileSync(env.SSL_CERT_FILE!, "utf8")).toBe(`SYSTEM CERTIFICATES\n${proxy.certificate}`);
  expect(f.runCheck.mock.calls[0]).toMatchObject([{ environment: { HTTPS_PROXY: url } }]);
  f.done();
});

test("a job without protected secrets gets no proxy", async () => {
  const f = protectedRun("claude", { proxy: null });
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await executeOneJob(f.options);

  expect(f.start.mock.calls[0]![0].env.HTTPS_PROXY).toBeUndefined();
  f.done();
});

test("the proxy pass is masked and a withheld secret is named", async () => {
  const f = protectedRun("claude", { withheld: ["APP_AI_KEY"] });
  const result = executeOneJob(f.options);
  await vi.waitFor(() => expect(f.start).toHaveBeenCalled());
  const env = f.start.mock.calls[0]![0].env;
  writeFileSync(env.FACTORY_PROGRESS_FILE!, `The proxy is ${env.HTTPS_PROXY}\n`);
  f.completion.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" });
  await result;
  const sent = JSON.stringify(f.calls.map((call) => call.body));

  expect(sent).not.toContain(proxy.pass);
  expect(sent).toContain("APP_AI_KEY is kept by the factory and could not be given to this job");
  f.done();
});

const earlier = { commit: "b".repeat(40), since: "a".repeat(40), generation: 2 };
const again = { generation: 2, headSha: earlier.commit };
const done = { sessionId: randomUUID(), stdout: "", stderr: "" };

test("a later attempt starts from the work an earlier one saved", async () => {
  const f = fixture({ expectsWork: true });
  f.options.savedWork = vi.fn(async () => earlier);
  f.completion.resolve(done);
  await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });

  expect(f.options.savedWork).toHaveBeenCalledWith(expect.anything(), jobId, "a".repeat(40), false);
  expect(f.createWorkspace).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ commit: earlier.commit }),
  );
  expect(f.start.mock.calls[0][1]).toContain("already committed on this branch");
  // Everything since the default branch is the job's, so the earlier commits are checked and delivered.
  expect(f.verify).toHaveBeenCalledWith(
    expect.objectContaining({ workspace: expect.objectContaining({ commit: earlier.since }) }),
  );
});

test("starting over ignores the saved work", async () => {
  const f = fixture({ startOver: true });
  f.options.savedWork = vi.fn(async () => earlier);
  f.completion.resolve(done);
  await executeOneJob(f.options);

  expect(f.options.savedWork).not.toHaveBeenCalled();
  expect(f.createWorkspace).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ commit: "a".repeat(40) }),
  );
});

test("when the saved work is gone, the job stops and says so instead of doing it again", async () => {
  const f = fixture({ expectsWork: true });
  f.options.savedWork = vi.fn(async () => undefined);

  await expect(executeOneJob(f.options)).rejects.toThrow("Start over");
  expect(f.start).not.toHaveBeenCalled();
  expect(JSON.stringify(f.calls)).toContain("Start over");
});

test("trying delivery again runs no agent and no checks, and never merges by itself", async () => {
  const f = fixture({ redeliver: again, expectsWork: true, deliveryMode: "auto_merge", repository: registered });
  const deliver = vi.fn(async () => delivered);
  f.options.deliver = deliver;
  f.options.savedWork = vi.fn(async () => earlier);
  f.options.publish = { tokens: { github: "gh-token" } };
  f.options.repositories = new Map([
    [
      job.repositoryId,
      { repositoryPath: "/repo", workspaceRoot: "/workspace", baseCommit: "a".repeat(40), hooksPath: "/hooks" },
    ],
  ]);

  await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });

  expect(f.start).not.toHaveBeenCalled();
  expect(f.verify).not.toHaveBeenCalled();
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ mode: "open_pr", generation: 3 }));
  const reports = f.calls.filter((call) => call.action === "report");
  expect(reports.map((call) => call.body.state)).toEqual(["working", "verifying", "ready"]);
  expect(reports[2].body.delivery).toEqual(delivered);
});

test("a saved branch with nothing on it is not presented as finished work", async () => {
  const f = fixture();
  f.options.savedWork = vi.fn(async () => ({ commit: "d".repeat(40), since: "d".repeat(40), generation: 2 }));
  f.completion.resolve(done);
  await executeOneJob(f.options);

  expect(f.createWorkspace).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ commit: "a".repeat(40) }),
  );
  expect(f.start.mock.calls[0][1]).not.toContain("already committed on this branch");
});

test("only the commits that failed to be delivered are delivered again", async () => {
  const f = fixture({ redeliver: { generation: 2, headSha: "e".repeat(40) }, expectsWork: true });
  f.options.savedWork = vi.fn(async () => earlier);

  await expect(executeOneJob(f.options)).rejects.toThrow("Start over");
  expect(f.start).not.toHaveBeenCalled();
});

test("saved work the pull request has moved away from stops the job instead of being redone", async () => {
  const f = fixture();
  f.options.savedWork = vi.fn(async () => ({ ...earlier, diverged: true }));

  await expect(executeOneJob(f.options)).rejects.toThrow("has changed");
  expect(f.start).not.toHaveBeenCalled();
});

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1]);
const designPack: Record<string, string | Buffer> = {
  "index.html": '<a href="home.html">Home</a>',
  "home.html": "<p>Hi</p>",
  "brief.md": "# Brief",
  "flow.md": "# Flow",
  "style.md": "# Style",
  "tokens.json": "{}",
  "shots/home.png": png,
};
const designPlan = {
  summary: "A shop for plants.",
  brief: "# Plants",
  phases: [
    { title: "The app with sample data", description: "Every screen, with sample plants.", sampleApp: true },
    { title: "Accounts", description: "People sign in." },
  ],
  repository: { name: "plants", description: "A shop for plants", private: false },
};

function writeDesign(env: NodeJS.ProcessEnv, files: Record<string, string | Buffer> = designPack) {
  mkdirSync(join(env.FACTORY_DESIGN_DIR!, "shots"), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(env.FACTORY_DESIGN_DIR!, path), content);
  }
}

/** A planner that designs, doing one of `rounds` each time it runs or is resumed. */
function designer(
  design: "new" | "existing",
  rounds: ((env: NodeJS.ProcessEnv) => void)[],
  extra: Record<string, unknown> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "factory-designer-"));
  const f = fixture({
    plan: {
      goalId: randomUUID(),
      title: "Plants",
      description: "A shop for plants.",
      product: true,
      newProject: design === "new",
      design,
      ...extra,
    },
  });
  const prompts: string[] = [];
  const environments: NodeJS.ProcessEnv[] = [];
  f.options.createWorkspace = async () => ({ path: join(dir, "job"), branch: "chore/plan", commit: "a".repeat(40) });
  f.options.start = async (config: RunnerConfiguration, prompt: string): Promise<AgentRun> => {
    prompts.push(prompt);
    environments.push(config.env);
    rounds[prompts.length - 1]?.(config.env);
    return {
      completion: Promise.resolve({ sessionId: "11111111-1111-4111-8111-111111111111", stdout: "", stderr: "" }),
      stop: async () => {},
    };
  };
  const designPosts = () => f.calls.filter((call) => call.action === "design").map((call) => call.body);
  const finalReport = () => f.calls.filter((call) => call.action === "report").at(-1)!.body;

  return {
    ...f,
    dir,
    prompts,
    environments,
    designPosts,
    finalReport,
    cleanup: () => rmSync(dir, { recursive: true }),
  };
}

const writePlanAndPack =
  (plan: unknown = designPlan, files?: Record<string, string | Buffer>) =>
  (env: NodeJS.ProcessEnv) => {
    writeFileSync(env.FACTORY_PLAN_FILE!, JSON.stringify(plan));
    writeDesign(env, files);
  };

test("a designing planner's pack is sent file by file before its plan, then its folder is removed", async () => {
  const d = designer("new", [writePlanAndPack()]);

  try {
    await executeOneJob(d.options);
    const posts = d.designPosts();

    expect(posts.map((post) => post.path).sort()).toEqual(Object.keys(designPack).sort());
    for (const post of posts) {
      expect(post).toMatchObject({ attemptId, generation: 3 });
      expect(Buffer.from(String(post.data), "base64")).toEqual(Buffer.from(designPack[String(post.path)]!));
    }
    const actions = d.calls.map((call) => call.action);
    expect(actions.lastIndexOf("design")).toBeLessThan(actions.lastIndexOf("report"));
    expect(d.finalReport()).toMatchObject({ state: "ready", plan: { phases: [{ sampleApp: true }, {}] } });
    expect(existsSync(d.environments[0]!.FACTORY_DESIGN_DIR!)).toBe(false);
  } finally {
    d.cleanup();
  }
});

test("a designing planner gets the design playbook and may ask up to three questions at once", async () => {
  const d = designer("new", [writePlanAndPack()]);
  const designPlaybook = readFileSync(join(import.meta.dirname, "..", "playbook", "design.md"), "utf8");
  const jobPlaybook = readFileSync(join(import.meta.dirname, "..", "playbook", "default.md"), "utf8");

  try {
    await executeOneJob(d.options);

    expect(d.prompts[0]).toContain(`# Playbook\n\n${designPlaybook.trim().split("\n")[0]}`);
    expect(d.prompts[0]).not.toContain(jobPlaybook.trim().split("\n")[0]);
    expect(d.prompts[0]).toContain("at most three questions, together in one message");
    expect(d.prompts[0]).not.toContain("write ONE clear question");
    expect(d.prompts[0]).toContain("FACTORY_DESIGN_DIR");
  } finally {
    d.cleanup();
  }
});

test("a page with a script sends the planner back to fix it, and only the fixed pack is sent", async () => {
  const d = designer("new", [
    writePlanAndPack(designPlan, { ...designPack, "home.html": "<p>Hi</p><SCRIPT>alert(1)</SCRIPT>" }),
    (env) => writeFileSync(join(env.FACTORY_DESIGN_DIR!, "home.html"), "<p>Fixed</p>"),
  ]);

  try {
    await executeOneJob(d.options);

    expect(d.prompts).toHaveLength(2);
    expect(d.prompts[1]).toContain("home.html");
    expect(d.prompts[1]).toContain("script");
    expect(d.prompts[1]).toContain("FACTORY_DESIGN_DIR");
    const home = d.designPosts().find((post) => post.path === "home.html")!;
    expect(Buffer.from(String(home.data), "base64").toString()).toBe("<p>Fixed</p>");
    expect(d.finalReport()).toMatchObject({ state: "ready" });
  } finally {
    d.cleanup();
  }
});

test("a design plan without the sample-data app first is sent back with the reason", async () => {
  const { sampleApp: _, ...first } = designPlan.phases[0]!;
  const d = designer("new", [
    writePlanAndPack({ ...designPlan, phases: [first, designPlan.phases[1]] }),
    (env) => writeFileSync(env.FACTORY_PLAN_FILE!, JSON.stringify(designPlan)),
  ]);

  try {
    await executeOneJob(d.options);

    expect(d.prompts[1]).toContain(
      'phases.0: the first goal is the real app with sample data, from the approved design, with "sampleApp": true',
    );
    expect(d.finalReport()).toMatchObject({ state: "ready" });
  } finally {
    d.cleanup();
  }
});

test("a new product whose pack is still missing after the fix fails, and sends no design files", async () => {
  const d = designer("new", [(env) => writeFileSync(env.FACTORY_PLAN_FILE!, JSON.stringify(designPlan))]);

  try {
    await executeOneJob(d.options);

    expect(d.prompts).toHaveLength(2);
    expect(d.prompts[1]).toContain("The design is missing");
    expect(d.designPosts()).toEqual([]);
    expect(d.finalReport()).toMatchObject({ state: "failed" });
  } finally {
    d.cleanup();
  }
});

test("an existing repository without screens gets a plain product plan, with nothing to send", async () => {
  const { repository: _, ...plan } = designPlan;
  const d = designer("existing", [
    (env) =>
      writeFileSync(
        env.FACTORY_PLAN_FILE!,
        JSON.stringify({ ...plan, phases: plan.phases.map(({ title, description }) => ({ title, description })) }),
      ),
  ]);

  try {
    await executeOneJob(d.options);

    expect(d.prompts).toHaveLength(1);
    expect(d.designPosts()).toEqual([]);
    expect(d.finalReport()).toMatchObject({ state: "ready", plan: { summary: designPlan.summary } });
  } finally {
    d.cleanup();
  }
});

test("an existing repository that does get a pack marks no sample-data app", async () => {
  // Goal 1 as the sample-data app, and the owner's look at it, are for new products only.
  const { repository: _, ...marked } = designPlan;
  const d = designer("existing", [writePlanAndPack(marked), writePlanAndPack(marked)]);

  try {
    await executeOneJob(d.options);

    expect(d.prompts[1]).toContain('an existing repository has no sample-data goal; remove "sampleApp"');
    expect(d.designPosts()).toEqual([]);
    expect(d.finalReport()).toMatchObject({ state: "failed" });
  } finally {
    d.cleanup();
  }
});

test("earlier versions are written read-only for the planner to start from", async () => {
  let seen: { text: string; mode: number }[] = [];
  const d = designer(
    "existing",
    [
      (env) => {
        const root = env.FACTORY_DESIGN_VERSIONS!;
        seen = ["v3/index.html", "v1/home.html"].map((path) => ({
          text: readFileSync(join(root, path), "utf8"),
          mode: statSync(join(root, path)).mode & 0o222,
        }));
        writePlanAndPack(designPlan)(env);
      },
    ],
    {
      designVersions: [
        { version: 3, files: [{ path: "index.html", text: "<p>Three</p>" }] },
        { version: 1, files: [{ path: "home.html", text: "<p>One</p>" }] },
      ],
    },
  );

  try {
    await executeOneJob(d.options);

    expect(seen).toEqual([
      { text: "<p>Three</p>", mode: 0 },
      { text: "<p>One</p>", mode: 0 },
    ]);
    expect(existsSync(d.environments[0]!.FACTORY_DESIGN_VERSIONS!)).toBe(false);
  } finally {
    d.cleanup();
  }
});

test("a design file the factory refuses fails the job instead of showing half a design", async () => {
  const d = designer("new", [writePlanAndPack()]);
  const handler = d.options.fetch!;
  d.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/design")) {
      await handler(input, init);
      return Response.json({ error: { code: "design_limit", message: "Too large" } }, { status: 409 });
    }
    return handler(input, init);
  }) as typeof fetch;

  try {
    await expect(executeOneJob(d.options)).rejects.toThrow("The factory did not take the design file");

    expect(d.designPosts()).toHaveLength(1);
    expect(d.finalReport()).toMatchObject({ state: "failed" });
  } finally {
    d.cleanup();
  }
});

test("a draft with a plan problem and two bad pages is sent back once with all three, and the fix is taken", async () => {
  const { sampleApp: _, ...first } = designPlan.phases[0]!;
  const d = designer("new", [
    writePlanAndPack(
      { ...designPlan, phases: [first, designPlan.phases[1]] },
      { ...designPack, "home.html": "<script>x</script>", "list.html": '<p onclick="x">Plants</p>' },
    ),
    writePlanAndPack(designPlan, { ...designPack, "list.html": "<p>Plants</p>" }),
  ]);

  try {
    await executeOneJob(d.options);

    expect(d.prompts).toHaveLength(2);
    expect(d.prompts[1]).toContain("phases.0: the first goal is the real app with sample data");
    expect(d.prompts[1]).toContain("home.html has a script");
    expect(d.prompts[1]).toContain("list.html has an event attribute");
    expect(d.prompts[1]).toContain("FACTORY_PLAN_FILE");
    expect(d.prompts[1]).toContain("FACTORY_DESIGN_DIR");
    expect(d.designPosts().map((post) => post.path)).toContain("list.html");
    expect(d.finalReport()).toMatchObject({ state: "ready", plan: { phases: [{ sampleApp: true }, {}] } });
  } finally {
    d.cleanup();
  }
});

const repositoryWithRules = {
  provider: "github",
  owner: "owner",
  name: "repo",
  defaultBranch: "main",
  playbook: "Always use tabs in this repository.",
  knowledge: "We store plants in Postgres.",
};

test("a designer for an existing repository also gets the repository's own rules, but not the job playbook", async () => {
  const jobPlaybook = readFileSync(join(import.meta.dirname, "..", "playbook", "default.md"), "utf8");
  const designPlaybook = readFileSync(join(import.meta.dirname, "..", "playbook", "design.md"), "utf8");
  const { repository: _, ...plan } = designPlan;
  const d = designer("existing", [writePlanAndPack(plan)]);
  const claim = d.options.fetch!;
  d.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await claim(input, init);
    if (!String(input).endsWith("/claim")) return response;
    const body = (await response.json()) as { lease: Record<string, unknown> };
    return Response.json({ ...body, lease: { ...body.lease, repository: repositoryWithRules } });
  }) as typeof fetch;
  mkdirSync(join(d.dir, "job", ".factory"), { recursive: true });
  writeFileSync(join(d.dir, "job", ".factory", "playbook.md"), "Screens live in app/screens.");

  try {
    await executeOneJob(d.options);

    expect(d.prompts[0]).toContain(designPlaybook.trim().split("\n")[0]);
    expect(d.prompts[0]).toContain("Always use tabs in this repository.");
    expect(d.prompts[0]).toContain("Screens live in app/screens.");
    expect(d.prompts[0]).toContain("We store plants in Postgres.");
    expect(d.prompts[0]).not.toContain(jobPlaybook.trim().split("\n")[0]);
  } finally {
    d.cleanup();
  }
});

test("a designer for a new product gets the design playbook only", async () => {
  const d = designer("new", [writePlanAndPack()]);
  const claim = d.options.fetch!;
  d.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await claim(input, init);
    if (!String(input).endsWith("/claim")) return response;
    const body = (await response.json()) as { lease: Record<string, unknown> };
    return Response.json({ ...body, lease: { ...body.lease, repository: repositoryWithRules } });
  }) as typeof fetch;

  try {
    await executeOneJob(d.options);

    expect(d.prompts[0]).not.toContain("Always use tabs in this repository.");
    expect(d.prompts[0]).not.toContain("We store plants in Postgres.");
  } finally {
    d.cleanup();
  }
});

const launchJobs = (without = "") =>
  [
    { title: "Pages", launchPart: "pages" },
    { title: "Listing", launchPart: "listing" },
    { title: "Shots", launchPart: "screenshots", dependsOn: [1] },
    { title: "First audit", launchPart: "audit-1", dependsOn: [0, 1, 2] },
    { title: "Second audit", launchPart: "audit-2", dependsOn: [3] },
  ].filter((job) => job.launchPart !== without);

test("a launch plan that lacks a part is sent back with the problem", async () => {
  const d = designer("existing", [], { design: undefined, product: false, storeLaunch: true });
  const rounds = [
    (env: NodeJS.ProcessEnv) =>
      writeFileSync(env.FACTORY_PLAN_FILE!, JSON.stringify({ summary: "s", jobs: [{ title: "Pages" }] })),
    (env: NodeJS.ProcessEnv) =>
      writeFileSync(env.FACTORY_PLAN_FILE!, JSON.stringify({ summary: "s", jobs: launchJobs() })),
  ];
  const original = d.options.start!;
  let round = 0;
  d.options.start = async (config, prompt, ...rest) => {
    const run = await original(config, prompt, ...rest);
    rounds[round++]?.(config.env);
    return run;
  };

  try {
    await executeOneJob(d.options);

    expect(d.prompts[1]).toContain('the launch needs exactly one job with "launchPart": "pages"');
    expect(d.finalReport()).toMatchObject({ state: "ready" });
  } finally {
    d.cleanup();
  }
});

test("a stray launch part in a new project's plan is sent back too", async () => {
  const d = designer("new", [], { design: undefined, product: false });
  const project = { name: "plants", description: "A shop for plants.", private: true };
  const plan = (launchPart?: string) => ({
    summary: "s",
    repository: project,
    jobs: [{ title: "Set up", launchPart }],
  });
  const rounds = [
    (env: NodeJS.ProcessEnv) => writeFileSync(env.FACTORY_PLAN_FILE!, JSON.stringify(plan("pages"))),
    (env: NodeJS.ProcessEnv) => writeFileSync(env.FACTORY_PLAN_FILE!, JSON.stringify(plan())),
  ];
  const original = d.options.start!;
  let round = 0;
  d.options.start = async (config, prompt, ...rest) => {
    const run = await original(config, prompt, ...rest);
    rounds[round++]?.(config.env);
    return run;
  };

  try {
    await executeOneJob(d.options);

    expect(d.prompts[1]).toContain('only a goal that launches an app to the App Store has "launchPart"');
  } finally {
    d.cleanup();
  }
});
