import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob } from "../src/workers/execution.ts";
import type { AgentRun, RunnerConfiguration } from "../src/agents/runner.ts";

const plan = {
  summary: "Add sign-in, then a profile page.",
  jobs: [
    { title: "Add sign-in", acceptanceCriteria: ["A user can sign in"] },
    { title: "Add a profile page", dependsOn: [0] },
  ],
};

async function run(writes: ((file: string) => void)[]) {
  const dir = mkdtempSync(join(tmpdir(), "factory-goals-"));
  const path = join(dir, "factory.sqlite");
  const stores = {
    jobs: new JobStore(path),
    claims: new ClaimStore(path),
    workers: new WorkerCredentialStore(path),
    repositories: new RepositoryStore(path),
    settings: new SettingsStore(path),
    goals: new GoalStore(path),
  };
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    ...stores, isIdempotencyConflict: () => false,
  });
  const workerApi = createWorkerApi({ claims: stores.claims, workers: stores.workers });
  const repository = stores.repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const created = await admin("createGoal", new Request("https://f.example/api/v1/goals", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repositoryId: repository.id, title: "Accounts", description: "People sign in.", provider: "claude" }),
  }));
  const { goal } = await created.json() as { goal: { id: string; progress: string; plannerJobId: string } };
  const { credential } = stores.workers.redeemEnrollment(
    stores.workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
  );
  const prompts: string[] = [];
  let call = 0;
  const result = await executeOneJob({
    apiUrl: "https://factory.example",
    credential,
    repositories: new Map([[repository.id, { repositoryPath: "/repo", workspaceRoot: dir, baseCommit: "a".repeat(40) }]]),
    runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
    supportedProviders: ["claude"],
    platform: "linux",
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const action = String(input).split("/").pop() as Parameters<typeof workerApi>[0];
      return workerApi(action, new Request(String(input), init));
    }) as typeof fetch,
    start: async (config: RunnerConfiguration, prompt: string): Promise<AgentRun> => {
      prompts.push(prompt);
      writes[call++]?.(config.env.FACTORY_PLAN_FILE!);
      return {
        completion: Promise.resolve({ sessionId: "11111111-1111-4111-8111-111111111111", stdout: "", stderr: "" }),
        stop: async () => {},
      };
    },
    createWorkspace: async () => ({ path: join(dir, "job"), branch: "chore/x", commit: "a".repeat(40) }),
    verify: async () => {
      throw new Error("A planner is never verified");
    },
    listCommits: async () => [],
    inspectRepositoryConfig: async () => [],
    safetyMarginMs: 100,
  });
  const fetched = await admin("getGoal", new Request(`https://f.example/api/v1/goals/${goal.id}`), { id: goal.id });
  const body = await fetched.json() as { goal: { progress: string }; plan: { plan: typeof plan } | null };
  const close = () => {
    Object.values(stores).forEach((store) => store.close());
    rmSync(dir, { recursive: true, force: true });
  };
  return { goal, result, body, prompts, close };
}

test("a goal queues a read-only planner whose valid plan is stored with the goal", async () => {
  const { goal, result, body, prompts, close } = await run([(file) => writeFileSync(file, JSON.stringify(plan))]);

  try {
    expect(goal.progress).toBe("planning");
    expect(result).toMatchObject({ status: "ready", jobId: goal.plannerJobId });
    expect(prompts[0]).toContain("You are planning, not building");
    expect(prompts[0]).toContain("# Goal: Accounts");
    expect(body.goal.progress).toBe("plan_ready");
    expect(body.plan?.plan.jobs.map((job) => job.title)).toEqual(["Add sign-in", "Add a profile page"]);
    expect(body.plan?.plan.jobs[1].dependsOn).toEqual([0]);
  } finally {
    close();
  }
});

test("an invalid plan gets one more try, then the planner job fails", async () => {
  const looped = { summary: "s", jobs: [{ title: "a", dependsOn: [1] }, { title: "b", dependsOn: [0] }] };
  const { result, body, prompts, close } = await run([
    (file) => writeFileSync(file, "not json"),
    (file) => writeFileSync(file, JSON.stringify(looped)),
  ]);

  try {
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("not valid JSON");
    expect(result.status).toBe("failed");
    expect(body.goal.progress).toBe("plan_failed");
    expect(body.plan).toBeNull();
  } finally {
    close();
  }
});
