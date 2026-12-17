import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { AgentTimeoutError } from "../src/agents/runner.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";

const start = Date.UTC(2026, 11, 11, 12);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "factory-timeout-"));
  const path = join(dir, "factory.sqlite");
  let now = start;
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path, { now: () => now });
  const workers = new WorkerCredentialStore(path);
  const api = createWorkerApi({ claims });
  const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: ["claude"] }).token);
  const { job } = jobs.create({
    repositoryId: "repo",
    title: "T",
    description: "",
    provider: "claude",
    workerId: null,
  });
  const claim = () => claims.claimForCredential(credential, randomUUID(), ["claude"]);

  return {
    jobs,
    job,
    claim,
    advance(ms: number) {
      now += ms;
    },
    /** Claims the job, starts it and lets it run out of time. */
    async timeOut() {
      const lease = claim()!;
      const reference = { attemptId: lease.attemptId, generation: lease.generation };
      claims.reportForCredential(credential, reference, "working");
      const response = await api(
        "report",
        new Request("https://f.example", {
          method: "POST",
          headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
          body: JSON.stringify({ ...reference, state: "failed", timedOut: true }),
        }),
      );

      return response.status;
    },
    alerts() {
      const db = openDatabase(path);
      try {
        return db
          .prepare("SELECT status FROM notification_outbox ORDER BY rowid")
          .all()
          .map((row) => row.status);
      } finally {
        db.close();
      }
    },
    close() {
      for (const store of [jobs, claims, workers]) {
        store.close();
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a job that ran out of time is tried once more by itself, then fails", async () => {
  const f = setup();

  try {
    expect(await f.timeOut()).toBe(200);
    expect(f.jobs.get(f.job.id)?.state).toBe("queued");
    expect(f.alerts()).toEqual([]);

    f.advance(2 * 60_000);
    expect(await f.timeOut()).toBe(200);
    expect(f.jobs.get(f.job.id)?.state).toBe("failed");
    expect(f.alerts()).toEqual(["failed"]);
  } finally {
    f.close();
  }
});

test("the second try waits a minute, so the first one's work is saved before it starts", async () => {
  const f = setup();

  try {
    await f.timeOut();
    f.advance(30_000);
    expect(f.claim()).toBeNull();
    f.advance(31_000);
    expect(f.claim()).toMatchObject({ generation: 2, moreTime: true });
  } finally {
    f.close();
  }
});

test.each([
  ["an ordinary try has the usual time", {}, 60_000],
  ["the try after one that ran out of time has twice as long", { moreTime: true }, 120_000],
])("the worker says the agent ran out of time instead of only failing the job: %s", async (_name, extra, timeoutMs) => {
  const limits: number[] = [];
  const root = mkdtempSync(join(tmpdir(), "factory-timeout-worker-"));
  const jobId = randomUUID();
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
  const reports: Record<string, unknown>[] = [];
  const options: WorkerExecutionOptions = {
    apiUrl: "https://factory.example",
    credential: `worker_${"a".repeat(43)}`,
    repositories: new Map([["repo-1", { repositoryPath: "/repo", workspaceRoot: root, baseCommit: "a".repeat(40) }]]),
    runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
    supportedProviders: ["claude"],
    platform: "linux",
    fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const action = String(input).split("/").pop()!;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (action === "claim") {
        return Response.json({
          lease: { attemptId: randomUUID(), generation: 1, expiresAt: Date.now() + 3_000, job, ...extra },
          serverNow: Date.now(),
        });
      }
      if (action === "heartbeat")
        return Response.json({ expiresAt: Date.now() + 3_000, answer: null, serverNow: Date.now() });
      reports.push(body);
      return Response.json({ job: { id: jobId, state: body.timedOut ? "queued" : body.state } });
    }) as typeof fetch,
    start: async (config) => {
      limits.push(config.timeoutMs);
      return { completion: Promise.reject(new AgentTimeoutError()), stop: async () => {} };
    },
    createWorkspace: async () => {
      mkdirSync(join(root, "job"), { recursive: true });
      return { path: join(root, "job"), branch: "feat/x", commit: "a".repeat(40) };
    },
    verify: async () => true,
    listCommits: async () => [],
    inspectRepositoryConfig: async () => [],
    safetyMarginMs: 100,
  };

  try {
    await expect(executeOneJob(options)).resolves.toMatchObject({ status: "failed", jobId });
    expect(reports.at(-1)).toMatchObject({ state: "failed", timedOut: true });
    expect(limits).toEqual([timeoutMs]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
