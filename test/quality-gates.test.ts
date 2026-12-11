import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { AgentRun } from "../src/agents/runner.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";

test("repository checks are saved through the API, validated, and carried in the lease", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-gates-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    isIdempotencyConflict: () => false,
  });
  const put = (body: object) =>
    admin(
      "putRepository",
      new Request("https://f.example/api/v1/repositories/github/acme/app", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ defaultBranch: "main", ...body }),
      }),
      { provider: "github", owner: "acme", name: "app" },
    );

  try {
    expect((await put({ checks: ["npm test\nrm -rf /"] })).status).toBe(400);
    expect((await put({ checks: Array.from({ length: 11 }, () => "true") })).status).toBe(400);
    const saved = await put({ checks: [" npm ci ", "npm test"] });
    expect(saved.status).toBe(200);
    const { repository } = (await saved.json()) as { repository: { id: string; checks: string[] } };
    expect(repository.checks).toEqual(["npm ci", "npm test"]);
    expect((await put({})).status).toBe(200);
    expect(repositories.get(repository.id)?.checks).toEqual(["npm ci", "npm test"]);

    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    jobs.create({
      repositoryId: repository.id,
      title: "T",
      description: "",
      provider: "claude",
      workerId: null,
      changeType: "feat",
    });
    const lease = claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    expect(lease.repository?.checks).toEqual(["npm ci", "npm test"]);
  } finally {
    settings.close();
    repositories.close();
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture(root: string, results: boolean[]) {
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
  const prompts: string[] = [];
  const sessions: (string | undefined)[] = [];
  const commands: string[] = [];
  let run = 0;
  const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const action = String(input).split("/").pop()!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ action, body });
    if (action === "claim") {
      return Response.json({
        lease: {
          attemptId: randomUUID(),
          generation: 1,
          expiresAt: Date.now() + 3_000,
          job,
          environment: { TOKEN_X: "v" },
          repository: { provider: "github", owner: "acme", name: "app", defaultBranch: "main", checks: ["npm test"] },
        },
        serverNow: Date.now(),
      });
    }
    if (action === "heartbeat")
      return Response.json({ expiresAt: Date.now() + 3_000, answer: null, serverNow: Date.now() });
    if (action === "proof") return Response.json({ id: randomUUID() });
    return Response.json({ job: { id: jobId, state: body.state } });
  });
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
    start: async (_config, prompt, _signal, sessionId): Promise<AgentRun> => {
      prompts.push(prompt);
      sessions.push(sessionId);
      return {
        completion: Promise.resolve({ sessionId: "11111111-1111-4111-8111-111111111111", stdout: "", stderr: "" }),
        stop: async () => {},
      };
    },
    createWorkspace: async () => ({ path: join(root, "job"), branch: "feat/x", commit: "a".repeat(40) }),
    verify: async () => true,
    runCheck: async ({ command, environment }) => {
      commands.push(command);
      expect(environment).toEqual({ TOKEN_X: "v" });
      const passed = results[run++] ?? false;
      return { passed, output: passed ? "ok" : "1 test failed" };
    },
    listCommits: async () => [],
    inspectRepositoryConfig: async () => [],
    safetyMarginMs: 100,
  };
  return { options, calls, prompts, sessions, commands };
}

test("a failing check goes back to the same agent session, and passing checks reach Review with their output", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-gates-worker-"));

  try {
    const f = fixture(root, [false, true]);
    await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });
    expect(f.commands).toEqual(["npm test", "npm test"]);
    expect(f.sessions).toEqual([undefined, "11111111-1111-4111-8111-111111111111"]);
    expect(f.prompts[1]).toContain("Command: npm test");
    expect(f.prompts[1]).toContain("1 test failed");
    const states = f.calls.filter((call) => call.action === "report").map((call) => call.body.state);
    expect(states).toEqual(["working", "verifying", "working", "verifying", "ready"]);
    const proofs = f.calls.filter((call) => call.action === "proof");
    expect(proofs.map((call) => call.body.name)).toEqual(["checks.txt", "checks.txt"]);
    expect(Buffer.from(String(proofs[1].body.data), "base64").toString()).toBe("$ npm test\npassed\nok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a check that keeps failing fails the job after two fixes", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-gates-fail-"));

  try {
    const f = fixture(root, [false, false, false]);
    await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "failed" });
    expect(f.commands).toHaveLength(3);
    expect(f.prompts).toHaveLength(3);
    expect(f.calls.filter((call) => call.action === "report").at(-1)?.body.state).toBe("failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
