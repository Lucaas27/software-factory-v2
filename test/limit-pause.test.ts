import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { AgentRun } from "../src/agents/runner.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { LimitStore } from "../src/storage/limits.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { AgentLimitError } from "../src/usage/limits.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";

const minute = 60_000;
const start = Date.UTC(2026, 11, 11, 12);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "factory-limit-pause-"));
  const path = join(dir, "factory.sqlite");
  let now = start;
  const clock = () => now;
  const stores = {
    jobs: new JobStore(path),
    claims: new ClaimStore(path, { now: clock }),
    limits: new LimitStore(path, { now: clock }),
    workers: new WorkerCredentialStore(path),
    repositories: new RepositoryStore(path),
    settings: new SettingsStore(path),
  };
  const { credential } = stores.workers.redeemEnrollment(
    stores.workers.issueEnrollment({ name: "w", providers: ["claude", "codex"] }).token,
  );
  const create = (provider: "claude" | "codex", title: string) =>
    stores.jobs.create({
      repositoryId: "repo",
      title,
      description: "",
      provider,
      workerId: null,
    }).job;
  const claim = () => stores.claims.claimForCredential(credential, randomUUID(), ["claude", "codex"]);
  const ref = ({ attemptId, generation }: { attemptId: string; generation: number }) => ({ attemptId, generation });

  return {
    ...stores,
    credential,
    create,
    claim,
    ref,
    advance(ms: number) {
      now += ms;
    },
    close() {
      Object.values(stores).forEach((store) => store.close());
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const reached = (resetsAt: number | null) => ({
  reached: true,
  resetsAt,
  windows: [{ window: "five_hour" as const, used: 1, resetsAt }],
});

test("a job stopped by the limit goes back to the queue, and that agent waits until it resets", () => {
  const f = setup();

  try {
    const first = f.create("claude", "First");
    f.create("claude", "Second");
    const lease = f.claim()!;
    f.claims.reportLimitsForCredential(f.credential, f.ref(lease), reached(start + 60 * minute));

    expect(f.jobs.get(first.id)?.state).toBe("queued");
    expect(f.claim()).toBeNull();
    // Another agent is not held up.
    f.create("codex", "Codex job");
    expect(f.claim()?.job.title).toBe("Codex job");

    f.advance(59 * minute);
    expect(f.claim()).toBeNull();
    f.advance(2 * minute);
    expect(f.claim()?.job.id).toBe(first.id);
    expect(f.limits.list()).toMatchObject([{ provider: "claude", windows: [{ window: "five_hour", used: 1 }] }]);
  } finally {
    f.close();
  }
});

test("without a reset time the agent is tried again in half an hour", () => {
  const f = setup();

  try {
    f.create("claude", "First");
    f.claims.reportLimitsForCredential(f.credential, f.ref(f.claim()!), reached(null));
    expect(f.limits.list()[0].pausedUntil).toBe(start + 30 * minute);
  } finally {
    f.close();
  }
});

test("an ordinary report records usage and pauses nothing", () => {
  const f = setup();

  try {
    f.create("claude", "First");
    const lease = f.claim()!;
    f.claims.reportLimitsForCredential(f.credential, f.ref(lease), {
      reached: false,
      resetsAt: null,
      windows: [{ window: "seven_day", used: 0.07, resetsAt: start + minute }],
    });

    expect(f.limits.list()).toEqual([
      {
        provider: "claude",
        updatedAt: start,
        pausedUntil: null,
        windows: [{ window: "seven_day", used: 0.07, resetsAt: start + minute }],
      },
    ]);
    expect(f.jobs.get(lease.job.id)?.state).toBe("claimed");
  } finally {
    f.close();
  }
});

test("the dashboard can read each agent's limits", async () => {
  const f = setup();
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs: f.jobs,
    workers: f.workers,
    repositories: f.repositories,
    settings: f.settings,
    limits: f.limits,
    isIdempotencyConflict: () => false,
  });

  try {
    f.limits.record("codex", reached(start + minute));
    const response = await admin("getLimits", new Request("https://f.example/api/v1/limits"));
    expect(await response.json()).toMatchObject({ limits: [{ provider: "codex", pausedUntil: start + minute }] });
  } finally {
    f.close();
  }
});

test("the worker hands a limited job back instead of failing it", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-limit-worker-"));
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
  const calls: { action: string; body: Record<string, unknown> }[] = [];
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
      calls.push({ action, body });
      if (action === "claim") {
        return Response.json({
          lease: { attemptId: randomUUID(), generation: 1, expiresAt: Date.now() + 3_000, job },
          serverNow: Date.now(),
        });
      }
      if (action === "heartbeat")
        return Response.json({ expiresAt: Date.now() + 3_000, answer: null, serverNow: Date.now() });
      if (action === "limits") return Response.json({ ok: true });
      return Response.json({ job: { id: jobId, state: body.state } });
    }) as typeof fetch,
    start: async (): Promise<AgentRun> => ({
      completion: Promise.reject(new AgentLimitError(reached(start))),
      stop: async () => {},
    }),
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
    await expect(executeOneJob(options)).resolves.toMatchObject({ status: "limited", jobId });
    expect(calls.find((call) => call.action === "limits")?.body.limits).toEqual(reached(start));
    expect(calls.map((call) => call.body.state)).not.toContain("failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
