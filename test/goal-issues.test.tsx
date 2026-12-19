import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { AgentRun } from "../src/agents/runner.ts";
import { PlanEditor } from "../src/components/goals/plan-editor";
import { PlanIssues } from "../src/components/pages/goal-page";
import { pullRequestBody } from "../src/delivery/publish.ts";
import { goalPlan, plannerPrompt } from "../src/goals/plan.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { goalSnapshot } from "../src/server/events/goal-runtime.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { GoalStateError, GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";

const issue = (number: number) => ({
  number,
  title: `Idea ${number}`,
  body: `Body of ${number}`,
  url: `https://github.com/acme/app/issues/${number}`,
});
const planned = (title: string, issues: number[], dependsOn: number[] = []) => ({
  title,
  description: "d",
  changeType: "feat",
  acceptanceCriteria: [],
  dependsOn,
  issues,
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "factory-goal-issues-"));
  const path = join(dir, "factory.sqlite");
  const stores = {
    goals: new GoalStore(path),
    jobs: new JobStore(path),
    claims: new ClaimStore(path),
    workers: new WorkerCredentialStore(path),
    repositories: new RepositoryStore(path),
    settings: new SettingsStore(path),
    audit: new AuditStore(path),
  };
  const db = new DatabaseSync(path);
  const repository = stores.repositories.ensure({
    provider: "github",
    owner: "acme",
    name: "app",
    defaultBranch: "main",
  });
  const { credential } = stores.workers.redeemEnrollment(
    stores.workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
  );
  const goalInput = { repositoryId: repository.id, title: "Ship it", description: "", provider: "claude" as const };

  return {
    ...stores,
    db,
    repository,
    credential,
    goalInput,
    path,
    /** Creates a goal for these issues and marks its planner finished. */
    goal(numbers: number[]) {
      const goal = stores.goals.create(goalInput, Date.now(), numbers.map(issue));
      db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(goal.plannerJobId);
      return goal;
    },
    imported(number: number) {
      return stores.jobs.create({
        repositoryId: repository.id,
        title: `Idea ${number}`,
        description: "",
        provider: "claude",
        workerId: null,
        held: true,
        externalIssue: { provider: "github", id: String(number), url: issue(number).url },
      }).job;
    },
    linksOf(jobId: string) {
      return db
        .prepare("SELECT number, closes FROM job_issues WHERE job_id = ? ORDER BY number")
        .all(jobId)
        .map((row) => ({ ...row }));
    },
    close() {
      [db, ...Object.values(stores)].forEach((store) => store.close());
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("the planner of a launch goal is told it is one", () => {
  const f = setup();

  try {
    f.goals.create({ ...f.goalInput, storeLaunch: true });
    const lease = f.claims.claimForCredential(f.credential, randomUUID(), ["claude"])!;
    expect(lease.plan?.storeLaunch).toBe(true);
  } finally {
    f.close();
  }
});

test("the planner is given the goal's issues and told to say which each job covers", () => {
  const f = setup();

  try {
    f.goals.create(f.goalInput, Date.now(), [issue(5), issue(9)]);
    const lease = f.claims.claimForCredential(f.credential, randomUUID(), ["claude"])!;
    expect(lease.plan?.issues).toEqual([issue(5), issue(9)]);

    const prompt = plannerPrompt(lease.plan!, "", lease.plan!.issues);
    expect(prompt).toContain("## Issue #5: Idea 5\n\nBody of 5");
    expect(prompt).toContain('"issues"');
    expect(plannerPrompt({ title: "t", description: "" })).not.toContain("## Issue");
  } finally {
    f.close();
  }
});

test("a plan may have up to thirty jobs", () => {
  const jobs = Array.from({ length: 30 }, (_, index) => planned(`J${index}`, []));
  expect(goalPlan.safeParse({ summary: "s", jobs }).success).toBe(true);
  expect(goalPlan.safeParse({ summary: "s", jobs: [...jobs, planned("one too many", [])] }).success).toBe(false);
});

test("approving links each job to its issues, and the last job of a split issue closes it", () => {
  const f = setup();

  try {
    const goal = f.goal([5, 9]);
    // Issue 5 is split; its first job in the list is the one that depends on the other.
    const [screen, store, other] = f.goals.approve(goal.id, {
      summary: "s",
      jobs: [planned("Screen", [5], [1]), planned("Store", [5]), planned("Other", [9])],
    });

    expect(f.linksOf(store)).toEqual([{ number: 5, closes: 0 }]);
    expect(f.linksOf(screen)).toEqual([{ number: 5, closes: 1 }]);
    expect(f.linksOf(other)).toEqual([{ number: 9, closes: 1 }]);
    expect(f.jobs.get(screen)?.description).toContain("https://github.com/acme/app/issues/5");
    // Importing now says the issue already has a job.
    expect([...f.jobs.jobsForIssues(f.repository.id, "github", ["5", "9"]).keys()].sort()).toEqual(["5", "9"]);
  } finally {
    f.close();
  }
});

test("the closing job waits for the other jobs of its issue", () => {
  const f = setup();

  try {
    const [first, second] = f.goals.approve(f.goal([5]).id, {
      summary: "s",
      jobs: [planned("First half", [5]), planned("Second half", [5])],
    });

    expect(f.jobs.dependencyIds(second)).toEqual([first]);
    expect(f.linksOf(second)).toEqual([{ number: 5, closes: 1 }]);
  } finally {
    f.close();
  }
});

test("approving replaces held jobs made from the same issues and leaves started ones", () => {
  const f = setup();

  try {
    const held = f.imported(5);
    const started = f.imported(9);
    f.db.prepare("UPDATE jobs SET state = 'working', held = 0 WHERE id = ?").run(started.id);
    const untouched = f.imported(11);
    const replaced: number[] = [];
    const goal = f.goal([5, 9, 11]);
    expect(f.goals.issuesOf(goal.id).map((item) => [item.number, item.replaces ?? null])).toEqual([
      [5, held.number],
      [9, null],
      [11, untouched.number],
    ]);

    const [first, second] = f.goals.approve(
      goal.id,
      {
        summary: "s",
        jobs: [planned("New five", [5]), planned("New nine", [9])],
      },
      { replaced },
    );

    expect(replaced).toEqual([held.number]);
    expect(f.jobs.get(held.id)).toBeNull();
    expect(f.jobs.get(started.id)).not.toBeNull();
    // Not in the plan, so it stays.
    expect(f.jobs.get(untouched.id)).not.toBeNull();
    expect(f.jobs.jobsForIssues(f.repository.id, "github", ["5", "9"])).toEqual(
      new Map([
        ["5", first],
        ["9", started.id],
      ]),
    );
    expect(f.linksOf(second)).toEqual([{ number: 9, closes: 1 }]);
  } finally {
    f.close();
  }
});

test("a plan cannot name an issue the goal was not given", () => {
  const f = setup();

  try {
    const goal = f.goal([5]);
    expect(() => f.goals.approve(goal.id, { summary: "s", jobs: [planned("J", [5, 77])] })).toThrow(GoalStateError);
    expect(f.goals.jobsOf(goal.id)).toEqual([]);
  } finally {
    f.close();
  }
});

test("a worker is told which issues its job closes, and the pull request says so", () => {
  const f = setup();

  try {
    const job = f.imported(5);
    f.jobs.release(job.id);
    const lease = f.claims.claimForCredential(f.credential, randomUUID(), ["claude"])!;
    expect(lease.issues).toEqual([{ number: 5, closes: true }]);

    const body = pullRequestBody(
      {
        id: "j",
        title: "T",
        description: "D",
        changeType: "feat",
        issues: [...lease.issues, { number: 6, closes: false }],
      },
      1,
    );
    expect(body).toContain("\nCloses #5\nPart of #6\n");
  } finally {
    f.close();
  }
});

test("jobs imported before this change close their issue too", () => {
  const f = setup();
  const job = f.imported(5);
  f.db.exec("DROP TABLE job_issues; DROP TABLE goal_issues; PRAGMA user_version = 36");
  const reopened = new JobStore(f.path);

  try {
    expect(f.linksOf(job.id)).toEqual([{ number: 5, closes: 1 }]);
  } finally {
    reopened.close();
    f.close();
  }
});

test("a new goal reads the chosen issues from GitHub", async () => {
  const f = setup();
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs: f.jobs,
    goals: f.goals,
    workers: f.workers,
    repositories: f.repositories,
    settings: f.settings,
    audit: f.audit,
    githubIssues: { listOpenIssues: async () => ({ issues: [issue(5), issue(9)], truncated: false }) },
    isIdempotencyConflict: () => false,
  });
  const create = (issues: number[]) =>
    admin(
      "createGoal",
      new Request("https://f.example/api/v1/goals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...f.goalInput, issues }),
      }),
    );

  try {
    expect((await create([404])).status).toBe(404);
    const response = await create([9]);
    expect(response.status).toBe(201);
    const { goal } = (await response.json()) as { goal: { id: string } };
    const detail = await admin("getGoal", new Request(`https://f.example/api/v1/goals/${goal.id}`), { id: goal.id });
    expect(((await detail.json()) as { issues: { number: number }[] }).issues.map((item) => item.number)).toEqual([9]);
  } finally {
    f.close();
  }
});

// The goal page replaces what it loaded with each live update, so both must carry the issues.
test("live updates of a goal carry its issues", () => {
  const f = setup();

  try {
    const goal = f.goal([5]);
    const live = JSON.parse(goalSnapshot(f.goals, goal.id)!) as { issues?: { number: number }[] };
    expect(live.issues?.map((item) => item.number)).toEqual([5]);
  } finally {
    f.close();
  }
});

test("the planner is asked again when its plan names an issue it was not given", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-goal-issues-worker-"));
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
  const prompts: string[] = [];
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
          lease: {
            attemptId: randomUUID(),
            generation: 1,
            expiresAt: Date.now() + 3_000,
            job,
            repository: { provider: "github", owner: "acme", name: "app", defaultBranch: "main" },
            plan: { goalId: randomUUID(), title: "G", description: "", issues: [issue(5)] },
          },
          serverNow: Date.now(),
        });
      }
      if (action === "heartbeat")
        return Response.json({ expiresAt: Date.now() + 3_000, answer: null, serverNow: Date.now() });
      reports.push(body);
      return Response.json({ job: { id: jobId, state: body.state } });
    }) as typeof fetch,
    start: async (config, prompt): Promise<AgentRun> => {
      prompts.push(prompt);
      writeFileSync(
        config.env.FACTORY_PLAN_FILE!,
        JSON.stringify({
          summary: "s",
          jobs: [planned("J", prompts.length === 1 ? [77] : [5])],
        }),
      );
      return {
        completion: Promise.resolve({ sessionId: "11111111-1111-4111-8111-111111111111", stdout: "", stderr: "" }),
        stop: async () => {},
      };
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
    await expect(executeOneJob(options)).resolves.toMatchObject({ status: "ready" });
    expect(prompts[0]).toContain("## Issue #5: Idea 5");
    expect(prompts[1]).toContain("#77");
    expect(reports.find((report) => report.plan)?.plan).toMatchObject({ jobs: [{ issues: [5] }] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("each planned job shows the issues it covers", () => {
  const plan = goalPlan.parse({ summary: "s", jobs: [planned("J", [5, 9])] });
  const output = renderToStaticMarkup(<PlanEditor plan={plan} onChange={() => {}} readOnly />);
  expect(output).toContain("Issue #5");
  expect(output).toContain("Issue #9");
});

test("a plan split into phases counts the issues its phases name as covered", () => {
  const issues = [issue(5), issue(9), issue(12)];
  const plan = goalPlan.parse({
    summary: "s",
    phases: [
      { title: "Clean up (#5)", description: "Tidy the repo." },
      { title: "Sign-in", description: "Covers #9." },
    ],
  });
  const output = renderToStaticMarkup(<PlanIssues issues={issues} plan={plan} />);
  expect(output).toContain("covers 2 of 3 GitHub issues");
  expect(output).toContain("#12");
  expect(output).not.toContain('Left out: <span><a href="https://github.com/acme/app/issues/5');
});

test("the planner is told to keep its summary short", () => {
  expect(plannerPrompt({ title: "t", description: "" })).toContain("at most 3 sentences");
});
