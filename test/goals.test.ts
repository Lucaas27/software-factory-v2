import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { AgentRun, RunnerConfiguration } from "../src/agents/runner.ts";
import { NEW_PROJECT_ID } from "../src/goals/new-project.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { GoalStateError, GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob } from "../src/workers/execution.ts";

const plan_ = {
  summary: "Add sign-in, then a profile page.",
  jobs: [
    { title: "Add sign-in", acceptanceCriteria: ["A user can sign in"] },
    { title: "Add a profile page", dependsOn: [0] },
  ],
};

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "factory-goals-"));
  const path = join(dir, "factory.sqlite");
  const stores = {
    jobs: new JobStore(path),
    claims: new ClaimStore(path),
    workers: new WorkerCredentialStore(path),
    repositories: new RepositoryStore(path),
    settings: new SettingsStore(path),
    goals: new GoalStore(path),
    audit: new AuditStore(path),
  };
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    ...stores,
    isIdempotencyConflict: () => false,
  });
  const workerApi = createWorkerApi({ claims: stores.claims });
  const repository = stores.repositories.ensure({
    provider: "github",
    owner: "acme",
    name: "app",
    defaultBranch: "main",
  });
  const created = await admin(
    "createGoal",
    new Request("https://f.example/api/v1/goals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repositoryId: repository.id,
        title: "Accounts",
        description: "People sign in.",
        provider: "claude",
      }),
    }),
  );
  const { goal } = (await created.json()) as { goal: { id: string; progress: string; plannerJobId: string } };
  const { credential } = stores.workers.redeemEnrollment(
    stores.workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
  );
  const prompts: string[] = [];

  async function plan(writes: ((file: string) => void)[]) {
    let call = 0;
    return executeOneJob({
      apiUrl: "https://factory.example",
      credential,
      repositories: new Map([
        [repository.id, { repositoryPath: "/repo", workspaceRoot: dir, baseCommit: "a".repeat(40) }],
      ]),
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
      createWorkspace: async () => ({
        path: join(dir, `job-${prompts.length}`),
        branch: "chore/x",
        commit: "a".repeat(40),
      }),
      verify: async () => {
        throw new Error("A planner is never verified");
      },
      listCommits: async () => [],
      inspectRepositoryConfig: async () => [],
      safetyMarginMs: 100,
    });
  }

  async function read() {
    const fetched = await admin("getGoal", new Request(`https://f.example/api/v1/goals/${goal.id}`), { id: goal.id });
    return (await fetched.json()) as {
      goal: { progress: string; state: string; jobs: { total: number } };
      plan: { plan: typeof plan_ } | null;
      messages: { author: string; text: string; createdAt: number; agent?: { provider: string } }[];
    };
  }

  function post(action: "sendGoalMessage" | "approveGoal" | "cancelGoal", body?: unknown) {
    const name = action === "sendGoalMessage" ? "messages" : action === "approveGoal" ? "approve" : "cancel";
    return admin(
      action,
      new Request(`https://f.example/api/v1/goals/${goal.id}/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { id: goal.id },
    );
  }

  const close = () => {
    Object.values(stores).forEach((store) => store.close());
    rmSync(dir, { recursive: true, force: true });
  };
  return { goal, stores, repository, prompts, plan, read, post, close };
}

async function run(writes: ((file: string) => void)[]) {
  const context = await setup();
  const result = await context.plan(writes);
  return { ...context, result, body: await context.read() };
}

test("a goal queues a read-only planner whose valid plan is stored with the goal", async () => {
  const { goal, result, body, prompts, close } = await run([(file) => writeFileSync(file, JSON.stringify(plan_))]);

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
  const looped = {
    summary: "s",
    jobs: [
      { title: "a", dependsOn: [1] },
      { title: "b", dependsOn: [0] },
    ],
  };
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

test("approving the plan creates its jobs with their dependencies, once", async () => {
  const { goal, stores, result, post, read, close } = await run([(file) => writeFileSync(file, JSON.stringify(plan_))]);

  try {
    expect(result.status).toBe("ready");
    expect(stores.jobs.get(goal.plannerJobId)?.state).toBe("done");
    const invalid = await post("approveGoal", { plan: { summary: "s", jobs: [] } });
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { error: { code: string } }).error.code).toBe("invalid_plan");

    const edited = {
      ...plan_,
      jobs: [...plan_.jobs, { title: "Add sign-out", outcome: "You can sign out.", dependsOn: [0] }],
    };
    const approved = await post("approveGoal", { plan: edited, held: true });
    expect(approved.status).toBe(200);
    const { jobIds } = (await approved.json()) as { jobIds: string[] };
    expect(jobIds).toHaveLength(3);

    const jobs = jobIds.map((id) => stores.jobs.get(id)!);
    expect(jobs.map((job) => job.title)).toEqual(["Add sign-in", "Add a profile page", "Add sign-out"]);
    expect(jobs[0].description).toContain("- A user can sign in");
    expect(jobs[2].description.startsWith("You can sign out.\n\n")).toBe(true);
    expect(jobs[0].description).toContain('Part of the goal "Accounts" (job 1 of 3).');
    expect(stores.jobs.heldIds(jobIds).size).toBe(3);
    expect(stores.jobs.dependencyIds(jobIds[1])).toEqual([jobIds[0]]);
    expect(stores.jobs.dependencyIds(jobIds[2])).toEqual([jobIds[0]]);

    const body = await read();
    expect(body.goal).toMatchObject({ state: "approved", progress: "running", jobs: { total: 3 } });
    const listed = (body as unknown as { jobs: { id: string; held: boolean; state: string; dependsOn: string[] }[] })
      .jobs;
    expect(listed.map((job) => job.id)).toEqual(jobIds);
    expect(listed[2]).toMatchObject({ held: true, state: "queued", dependsOn: [jobIds[0]] });
    expect((await post("approveGoal", { plan: edited })).status).toBe(409);
    expect((await post("sendGoalMessage", { text: "More" })).status).toBe(409);

    const summaries = stores.audit.timeline({ limit: 50 }).map((entry) => entry.summary);
    expect(summaries).toContain('Approved the plan for "Accounts": 3 jobs, held');
    expect(summaries).toContain("Wrote the plan: Plan: Accounts");
  } finally {
    close();
  }
});

test("a message asks the planner again with the conversation, and its new plan replies", async () => {
  const context = await setup();

  try {
    expect((await context.post("sendGoalMessage", { text: "Too early" })).status).toBe(201);
    await context.plan([(file) => writeFileSync(file, JSON.stringify(plan_))]);
    let body = await context.read();
    expect(body.messages.map((message) => message.author)).toEqual(["you", "planner"]);
    expect(body.messages[1].text).toBe(plan_.summary);

    const sent = await context.post("sendGoalMessage", { text: "Use magic links instead of passwords" });
    expect(await sent.json()).toMatchObject({ replanning: true });
    expect((await context.read()).goal.progress).toBe("planning");
    expect((await context.post("approveGoal", { plan: plan_ })).status).toBe(409);

    const second = { summary: "Magic links, then a profile page.", jobs: [{ title: "Add magic links" }] };
    const result = await context.plan([(file) => writeFileSync(file, JSON.stringify(second))]);
    expect(result.status).toBe("ready");
    expect(context.prompts[1]).toContain("Person: Use magic links instead of passwords");
    expect(context.prompts[1]).toContain(`You (planner): ${plan_.summary}`);

    body = await context.read();
    expect(body.goal.progress).toBe("plan_ready");
    expect(body.plan?.plan.jobs.map((job) => job.title)).toEqual(["Add magic links"]);
    expect(body.messages.at(-1)).toMatchObject({ author: "planner", text: second.summary });
  } finally {
    context.close();
  }
});

test("cancelling a goal stops a planner that has not started", async () => {
  const context = await setup();

  try {
    const cancelled = await context.post("cancelGoal");
    expect(cancelled.status).toBe(200);
    expect((await context.read()).goal.progress).toBe("cancelled");
    expect(context.stores.jobs.get(context.goal.plannerJobId)?.state).toBe("stopped");
    expect((await context.post("sendGoalMessage", { text: "Wait" })).status).toBe(409);
  } finally {
    context.close();
  }
});

test("a question is answered without touching the plan, which the planner is shown", async () => {
  const context = await run([(file) => writeFileSync(file, JSON.stringify(plan_))]);
  const { post, plan, read, prompts, close } = context;

  try {
    await post("sendGoalMessage", { text: "Do we need accounts at all?" });
    const result = await plan([(file) => writeFileSync(join(file, "..", "reply.md"), "No, not yet.")]);

    expect(result.status).toBe("ready");
    expect(prompts[1]).toContain("# The plan as it stands");
    expect(prompts[1]).toContain('"title":"Add a profile page"');
    expect(prompts[1]).toContain("FACTORY_REPLY_FILE");

    const body = await read();
    expect(body.goal.progress).toBe("plan_ready");
    expect(body.plan?.plan.jobs.map((job) => job.title)).toEqual(["Add sign-in", "Add a profile page"]);
    expect(body.messages.at(-1)).toMatchObject({
      author: "planner",
      text: "No, not yet.",
      agent: { provider: "claude" },
    });
  } finally {
    close();
  }
});

test("a first plan cannot be answered with words alone", async () => {
  const reply = (file: string) => writeFileSync(join(file, "..", "reply.md"), "Sure.");
  const { result, body, prompts, close } = await run([reply, reply]);

  try {
    expect(prompts[0]).not.toContain("# The plan as it stands");
    expect(result.status).toBe("failed");
    expect(body.messages).toEqual([]);
  } finally {
    close();
  }
});

const designed = {
  summary: "A shop.",
  brief: "People reserve bread.",
  phases: [
    { title: "Sample app", description: "The app with sample data.", sampleApp: true },
    { title: "Real data", description: "Orders are saved." },
  ],
  repository: { name: "shop" },
};
const oneJob = { summary: "s", jobs: [{ title: "Do it" }] };

function designSetup() {
  const dir = mkdtempSync(join(tmpdir(), "factory-design-goals-"));
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const goals = new GoalStore(path);
  const db = openDatabase(path);
  const repository = repositories.ensure({ provider: "github", owner: "acme", name: "shop", defaultBranch: "main" });
  const plannerDone = (goalId: string) =>
    db.prepare("UPDATE jobs SET state = 'done' WHERE id = (SELECT planner_job_id FROM goals WHERE id = ?)").run(goalId);
  const product = () => {
    const goal = goals.create({
      repositoryId: NEW_PROJECT_ID,
      title: "Shop",
      description: "People reserve bread.",
      provider: "claude",
      product: true,
      design: "new",
    });
    plannerDone(goal.id);
    return goal;
  };
  const finish = (goalId: string) => {
    plannerDone(goalId);
    const [job] = goals.approve(goalId, oneJob);
    db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(job);
  };

  return {
    goals,
    repository,
    product,
    finish,
    close: () => {
      db.close();
      goals.close();
      repositories.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a designed new product is a product from the start, with no chat first", () => {
  const f = designSetup();

  try {
    const goal = f.product();
    expect(goal).toMatchObject({ newProject: true, product: true, design: "new" });
    expect(goal.discussing).toBeUndefined();
  } finally {
    f.close();
  }
});

test("a designed new product is split once its repository exists, and phase 1 waits for the owner's look", () => {
  const f = designSetup();

  try {
    const goal = f.product();
    expect(() => f.goals.approvePhases(goal.id, designed)).toThrow(GoalStateError);
    f.goals.assignRepository(goal.id, f.repository.id);
    const { sampleApp: _, ...plain } = designed.phases[0];
    expect(() => f.goals.approvePhases(goal.id, { ...designed, phases: [plain, designed.phases[1]] })).toThrow(
      /sampleApp/,
    );

    const [one, two] = f.goals.approvePhases(goal.id, designed);
    expect(f.goals.get(one)).toMatchObject({ lookCheck: true, repositoryId: f.repository.id });
    expect(f.goals.get(one)?.description).toContain("Build to the approved design in `design/`.");
    expect(f.goals.get(two)?.lookCheck).toBeUndefined();

    f.finish(one);
    expect(f.goals.startReadyPhases()).toEqual([]);
    expect(f.goals.lookedRight(two)).toBe(false);
    expect(f.goals.lookedRight(one, 5)).toBe(true);
    expect(f.goals.get(one)?.lookedAt).toBe(5);
    expect(f.goals.startReadyPhases()).toEqual([two]);
    expect(f.goals.lookedRight(one)).toBe(false);
  } finally {
    f.close();
  }
});

test("a reply instead of Looks right makes a fix goal, and only before the look", () => {
  const f = designSetup();

  try {
    const goal = f.product();
    f.goals.assignRepository(goal.id, f.repository.id);
    const [one, two] = f.goals.approvePhases(goal.id, designed);
    f.finish(one);

    const fix = f.goals.addFix(one, "The buttons are too small.");
    expect(fix).toMatchObject({
      title: "Fix: Sample app",
      repositoryId: f.repository.id,
      provider: "claude",
      fixesGoalId: one,
      state: "draft",
    });
    expect(fix.description).toBe("The buttons are too small.\n\nCompare with `design/`.");
    expect(f.goals.startReadyPhases()).toEqual([]);
    expect(() => f.goals.addFix(two, "No.")).toThrow(GoalStateError);

    f.goals.lookedRight(one);
    expect(() => f.goals.addFix(one, "Again.")).toThrow(GoalStateError);
  } finally {
    f.close();
  }
});
