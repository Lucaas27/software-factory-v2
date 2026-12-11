import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { goalPlan, plannerPrompt } from "../src/goals/plan.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { goalSnapshot } from "../src/server/events/goal-runtime.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { GoalStateError, GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const phases = [
  { title: "Accounts", description: "Sign-up and sign-in." },
  { title: "Billing", description: "Plans and invoices. Needs the accounts from phase 1." },
  { title: "Reports", description: "Usage reports." },
];
const split = { summary: "Three phases.", phases };
const oneJob = { title: "Do it", description: "", changeType: "feat" as const, acceptanceCriteria: [], dependsOn: [] };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "factory-staged-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const goals = new GoalStore(path);
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const workers = new WorkerCredentialStore(path);
  const audit = new AuditStore(path);
  const claims = new ClaimStore(path);
  const db = openDatabase(path);
  const repository = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    goals,
    audit,
    isIdempotencyConflict: () => false,
  });
  const call = (action: Parameters<typeof admin>[0], method: string, url: string, body?: object, params = {}) =>
    admin(
      action,
      new Request(`https://f.example${url}`, {
        method,
        ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      }),
      params,
    );
  /** A big goal whose planner is finished, ready to approve. */
  const bigGoal = (extra: object = {}) => {
    const goal = goals.create({
      repositoryId: repository.id,
      title: "Big thing",
      description: "Everything.",
      provider: "claude",
      model: "opus",
      planner: { provider: "codex" },
      ...extra,
    });
    db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(goal.plannerJobId);
    return goal;
  };
  const plannerHeld = (goalId: string) =>
    Boolean(
      (
        db.prepare("SELECT held FROM jobs WHERE id = (SELECT planner_job_id FROM goals WHERE id = ?)").get(goalId) as {
          held: number;
        }
      ).held,
    );
  /** Approves a phase's plan with one job and finishes that job. */
  const finishPhase = (goalId: string) => {
    db.prepare("UPDATE jobs SET state = 'done' WHERE id = (SELECT planner_job_id FROM goals WHERE id = ?)").run(goalId);
    const ids = goals.approve(goalId, { summary: "s", jobs: [oneJob] });
    db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(ids[0]);
  };

  return {
    jobs,
    goals,
    repository,
    call,
    bigGoal,
    plannerHeld,
    finishPhase,
    db,
    audit,
    close: () => {
      db.close();
      claims.close();
      audit.close();
      workers.close();
      settings.close();
      repositories.close();
      goals.close();
      jobs.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a plan is either jobs or phases, never both and never neither", () => {
  expect(goalPlan.safeParse(split).success).toBe(true);
  expect(goalPlan.safeParse({ summary: "s", jobs: [oneJob] }).success).toBe(true);
  expect(goalPlan.safeParse({ summary: "s", jobs: [oneJob], phases }).success).toBe(false);
  expect(goalPlan.safeParse({ summary: "s" }).success).toBe(false);
  expect(goalPlan.safeParse({ summary: "s", phases: [phases[0]] }).success).toBe(false);
  expect(goalPlan.safeParse({ summary: "s", phases: Array.from({ length: 9 }, () => phases[0]) }).success).toBe(false);
});

test("the planner is offered the split, but a phase is told to plan jobs only", () => {
  const goal = { title: "Big", description: "" };

  expect(plannerPrompt(goal)).toContain("phases");
  expect(plannerPrompt(goal, "", [], true)).not.toContain("phases");
  expect(plannerPrompt(goal, "", [], false, true)).not.toContain('"phases"');
  expect(plannerPrompt(goal, "", [], false, true)).toContain("one phase of a larger goal");
});

test("approving a split plan makes one goal per phase, the first planned now and the rest waiting", () => {
  const f = setup();
  const parent = f.bigGoal();

  expect(() => f.goals.approve(parent.id, split)).toThrow(GoalStateError);
  const ids = f.goals.approvePhases(parent.id, split);
  const children = ids.map((id) => f.goals.summary(id)!);

  expect(children.map((goal) => goal.title)).toEqual(["Accounts", "Billing", "Reports"]);
  expect(children.map((goal) => goal.progress)).toEqual(["planning", "waiting", "waiting"]);
  expect(children.map((goal) => f.plannerHeld(goal.id))).toEqual([false, true, true]);
  expect(children[1]).toMatchObject({
    repositoryId: f.repository.id,
    provider: "claude",
    model: "opus",
    planner: { provider: "codex" },
    parent: { id: parent.id, title: "Big thing", phase: 2, of: 3 },
  });
  expect(children[1].description).toContain("Plans and invoices.");
  expect(children[1].description).toContain("phase 2 of 3");
  expect(children[1].description).toContain("1. Accounts");
  expect(f.goals.get(parent.id)?.state).toBe("approved");
  expect(f.goals.summary(parent.id)).toMatchObject({ progress: "running", phases: { total: 3, done: 0 } });
  expect(() => f.goals.approvePhases(parent.id, split)).toThrow(GoalStateError);
  f.close();
});

test("a phase cannot be split again, and a new project cannot be split", () => {
  const f = setup();
  const parent = f.bigGoal();
  const [first] = f.goals.approvePhases(parent.id, split);
  f.db.prepare("UPDATE jobs SET state = 'done' WHERE id = (SELECT planner_job_id FROM goals WHERE id = ?)").run(first);

  expect(() => f.goals.approvePhases(first, split)).toThrow(/cannot be split again/);
  f.close();
});

test("the next phase is planned once the one before it is finished, and not before", () => {
  const f = setup();
  const parent = f.bigGoal();
  const [one, two, three] = f.goals.approvePhases(parent.id, split);

  expect(f.goals.startReadyPhases()).toEqual([]);
  f.finishPhase(one);
  expect(f.goals.startReadyPhases()).toEqual([two]);
  expect(f.plannerHeld(two)).toBe(false);
  expect(f.plannerHeld(three)).toBe(true);
  expect(f.goals.startReadyPhases()).toEqual([]);
  expect(f.goals.summary(two)?.progress).toBe("planning");

  f.finishPhase(two);
  expect(f.goals.startReadyPhases()).toEqual([three]);
  expect(f.goals.summary(parent.id)).toMatchObject({ progress: "running", phases: { total: 3, done: 2 } });
  f.finishPhase(three);
  expect(f.goals.summary(parent.id)).toMatchObject({ progress: "done", phases: { total: 3, done: 3 } });
  f.close();
});

test("a waiting phase can be started by hand, and only a waiting one", () => {
  const f = setup();
  const parent = f.bigGoal();
  const [one, two] = f.goals.approvePhases(parent.id, split);

  expect(() => f.goals.startPhase(one)).toThrow(GoalStateError);
  f.goals.startPhase(two);
  expect(f.plannerHeld(two)).toBe(false);
  expect(() => f.goals.startPhase(two)).toThrow(GoalStateError);
  f.close();
});

test("through the API: approving a split, reading the phases, starting one by hand", async () => {
  const f = setup();
  const parent = f.bigGoal();
  const approved = await f.call(
    "approveGoal",
    "POST",
    `/api/v1/goals/${parent.id}/approve`,
    { plan: split },
    { id: parent.id },
  );
  expect(approved.status).toBe(200);
  const body = (await approved.json()) as { jobIds: string[]; goalIds: string[] };

  expect(body.jobIds).toEqual([]);
  expect(body.goalIds).toHaveLength(3);
  // Not [0]: the phases' own planner jobs are stamped a few milliseconds ahead, so they can sort first.
  expect(f.audit.timeline({}).map((entry) => entry.summary)).toContain(
    'Approved the split of "Big thing" into 3 phases',
  );

  const detail = (await (
    await f.call("getGoal", "GET", `/api/v1/goals/${parent.id}`, undefined, { id: parent.id })
  ).json()) as { children: { id: string; title: string; phase: number; progress: string }[] };
  expect(detail.children.map((child) => [child.phase, child.title, child.progress])).toEqual([
    [1, "Accounts", "planning"],
    [2, "Billing", "waiting"],
    [3, "Reports", "waiting"],
  ]);

  // The live page is fed from the same data.
  const live = JSON.parse(goalSnapshot(f.goals, parent.id)!) as { children: { title: string }[] };
  expect(live.children.map((child) => child.title)).toEqual(["Accounts", "Billing", "Reports"]);

  const start = await f.call("startGoalPhase", "POST", `/api/v1/goals/${body.goalIds[1]}/start`, undefined, {
    id: body.goalIds[1],
  });
  expect(start.status).toBe(204);
  expect(f.plannerHeld(body.goalIds[1])).toBe(false);
  expect(
    (
      await f.call("startGoalPhase", "POST", `/api/v1/goals/${body.goalIds[1]}/start`, undefined, {
        id: body.goalIds[1],
      })
    ).status,
  ).toBe(409);
  f.close();
});

test("the goal page gets the same detail from the API and from the live stream", async () => {
  const f = setup();
  const parent = f.bigGoal();
  f.goals.approvePhases(parent.id, split);
  const api = await (await f.call("getGoal", "GET", `/api/v1/goals/${parent.id}`, undefined, { id: parent.id })).json();

  expect(JSON.parse(goalSnapshot(f.goals, parent.id)!)).toEqual(api);
  expect(Object.keys(api).sort()).toEqual(["children", "goal", "issues", "jobs", "messages", "plan"]);
  f.close();
});
