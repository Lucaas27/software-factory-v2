import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { AgentRun, RunnerConfiguration } from "../src/agents/runner.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { parseUsage, type RunUsage } from "../src/usage/model.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";

const jobInput = {
  repositoryId: "github:o/r",
  title: "T",
  description: "",
  provider: "claude" as const,
  workerId: null,
  changeType: "feat" as const,
};

test("token counts are read from Claude and Codex output, and nothing is made up for other output", () => {
  const claude = JSON.stringify({
    type: "result",
    is_error: false,
    session_id: randomUUID(),
    total_cost_usd: 0.42,
    usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 },
  });
  expect(parseUsage("claude", claude)).toEqual({
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 300,
    cacheWriteTokens: 40,
    costUsd: 0.42,
  });
  expect(parseUsage("claude", JSON.stringify({ usage: { input_tokens: -5, output_tokens: "x" } }))).toEqual({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null,
  });
  expect(parseUsage("claude", "not json")).toBeUndefined();
  expect(parseUsage("claude", JSON.stringify({ result: "ok" }))).toBeUndefined();

  const codex = [
    JSON.stringify({ type: "thread.started", thread_id: randomUUID() }),
    "garbage line",
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 },
    }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 5 } }),
  ].join("\n");
  expect(parseUsage("codex", codex)).toEqual({
    inputTokens: 700,
    outputTokens: 55,
    cacheReadTokens: 800,
    cacheWriteTokens: 0,
    costUsd: null,
  });
  expect(parseUsage("codex", JSON.stringify({ type: "thread.started" }))).toBeUndefined();
  expect(parseUsage("copilot", "anything")).toBeUndefined();
});

test("usage is stored per run through the worker API, validated, tied to a live lease, and summed by day", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".factory-usage-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const api = createWorkerApi({ claims, workers });

  try {
    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const { job } = jobs.create(jobInput);
    const other = jobs.create({ ...jobInput, repositoryId: "github:o/other", title: "Other" }).job;
    const lease = claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    const send = async (usage: Record<string, unknown>, token = credential) => {
      const response = await api(
        "usage",
        new Request("https://f.example", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ attemptId: lease.attemptId, generation: lease.generation, ...usage }),
        }),
      );
      return response.status;
    };
    const run = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 10, costUsd: 0.5 };

    expect(await send(run)).toBe(200);
    expect(await send({ ...run, costUsd: null })).toBe(200);
    expect(await send({ ...run, inputTokens: -1 })).toBe(400);
    expect(await send({ ...run, extra: 1 })).toBe(400);
    expect(await send(run, `worker_${"b".repeat(43)}`)).toBe(401);

    const summary = jobs.usageSummary(30);
    expect(summary.total).toEqual({
      runs: 2,
      inputTokens: 200,
      outputTokens: 100,
      cacheReadTokens: 2000,
      cacheWriteTokens: 20,
      costUsd: 0.5,
      costKnownRuns: 1,
    });
    expect(summary.byDay).toHaveLength(1);
    expect(jobs.usageSummary(30, "github:o/r").total.runs).toBe(2);
    expect(jobs.usageSummary(30, other.repositoryId).total.runs).toBe(0);
    expect(jobs.usageSummary(7, undefined, Date.now() + 8 * 86_400_000).total.runs).toBe(0);

    for (let index = 0; index < 60; index++) {
      await send(run);
    }
    expect(jobs.usageSummary(30).total.runs).toBe(50);

    claims.reportForCredential(credential, { attemptId: lease.attemptId, generation: lease.generation }, "failed");
    expect(await send(run)).toBe(409);
    expect(job.id).toBeTruthy();
  } finally {
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the worker reports each run's usage and a failed upload does not fail the job", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-usage-"));

  try {
    const jobId = randomUUID();
    const attemptId = randomUUID();
    const job = {
      ...jobInput,
      id: jobId,
      state: "claimed" as const,
      version: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const calls: { action: string; body: Record<string, any> }[] = [];
    const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const action = String(input).split("/").pop()!;
      const body = JSON.parse(String(init?.body));
      calls.push({ action, body });
      if (action === "claim") {
        return Response.json({
          lease: { attemptId, generation: 1, expiresAt: Date.now() + 3_000, job },
          serverNow: Date.now(),
        });
      }
      if (action === "heartbeat")
        return Response.json({ expiresAt: Date.now() + 3_000, answer: null, serverNow: Date.now() });
      if (action === "usage") return new Response("{}", { status: 500 });
      return Response.json({ job: { id: jobId, state: body.state } });
    });
    const sessionId = randomUUID();
    const usage = (costUsd: number): RunUsage => ({
      inputTokens: 5,
      outputTokens: 6,
      cacheReadTokens: 7,
      cacheWriteTokens: 8,
      costUsd,
    });
    const costs = [0.3, 0.5];
    const options: WorkerExecutionOptions = {
      apiUrl: "https://factory.example",
      credential: `worker_${"a".repeat(43)}`,
      repositories: new Map([
        [job.repositoryId, { repositoryPath: "/repo", workspaceRoot: root, baseCommit: "a".repeat(40) }],
      ]),
      runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
      supportedProviders: ["claude"],
      platform: "linux",
      fetch: fetchStub as typeof fetch,
      start: vi.fn(
        async (_config: RunnerConfiguration, _prompt: string): Promise<AgentRun> => ({
          completion: Promise.resolve({ sessionId, stdout: "", stderr: "", usage: usage(costs.shift()!) }),
          stop: async () => {},
        }),
      ),
      createWorkspace: async () => ({ path: join(root, "job"), branch: "feat/x", commit: "a".repeat(40) }),
      verify: async () => true,
      listCommits: async () => [],
      inspectRepositoryConfig: async () => [],
      safetyMarginMs: 100,
    };

    await expect(executeOneJob(options)).resolves.toMatchObject({ status: "ready" });
    const sent = calls.filter((call) => call.action === "usage");
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject({ attemptId, generation: 1, inputTokens: 5, costUsd: 0.3 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
