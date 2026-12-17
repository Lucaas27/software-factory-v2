import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { DesignStore } from "../src/storage/designs.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

async function withFactory(
  run: (factory: ReturnType<typeof open> & { path: string }) => Promise<void> | void,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-planner-agent-"));
  const path = join(dir, "factory.sqlite");
  const factory = { ...open(path), path };

  try {
    await run(factory);
  } finally {
    factory.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function open(path: string) {
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const goals = new GoalStore(path);
  const audit = new AuditStore(path);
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
  const repository = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const call = (action: Parameters<typeof admin>[0], method: string, url: string, body?: object, params = {}) =>
    admin(
      action,
      new Request(`https://f.example${url}`, {
        method,
        ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      }),
      params,
    );

  return {
    jobs,
    goals,
    repository,
    settings,
    audit,
    call,
    claims,
    workers,
    close: () => {
      audit.close();
      goals.close();
      settings.close();
      repositories.close();
      workers.close();
      claims.close();
      jobs.close();
    },
  };
}

test("a goal is planned by the agent that will build it unless a planner is chosen", () =>
  withFactory(({ jobs, goals, repository }) => {
    const same = goals.create({ repositoryId: repository.id, title: "A", provider: "claude", model: "opus" });
    expect(same).not.toHaveProperty("planner");
    expect(jobs.get(same.plannerJobId!)).toMatchObject({ provider: "claude", model: "opus" });

    const own = goals.create({
      repositoryId: repository.id,
      title: "B",
      provider: "claude",
      model: "haiku",
      planner: { provider: "codex", effort: "high" },
    });
    expect(own).toMatchObject({ provider: "claude", model: "haiku", planner: { provider: "codex", effort: "high" } });
    expect(jobs.get(own.plannerJobId!)).toMatchObject({ provider: "codex", effort: "high" });
    expect(jobs.get(own.plannerJobId!)).not.toHaveProperty("model");
  }));

test("changing the jobs' agent leaves a chosen planner alone, and follows it when there is none", () =>
  withFactory(({ jobs, goals, repository }) => {
    const own = goals.create({
      repositoryId: repository.id,
      title: "B",
      provider: "claude",
      planner: { provider: "codex" },
    });
    goals.setAgent(own.id, { provider: "copilot" });
    expect(goals.get(own.id)).toMatchObject({ provider: "copilot", planner: { provider: "codex" } });
    expect(jobs.get(own.plannerJobId!)).toMatchObject({ provider: "codex" });

    const same = goals.create({ repositoryId: repository.id, title: "A", provider: "claude" });
    goals.setAgent(same.id, { provider: "copilot" });
    expect(jobs.get(same.plannerJobId!)).toMatchObject({ provider: "copilot" });
  }));

test("a draft goal's planner can be set and put back, through the API, and is written to the history", () =>
  withFactory(async ({ jobs, goals, repository, call, audit }) => {
    const goal = goals.create({ repositoryId: repository.id, title: "Goal", provider: "claude", model: "opus" });
    const url = `/api/v1/goals/${goal.id}/planner`;

    expect(
      (await call("setGoalPlanner", "PUT", url, { provider: "codex", effort: "high" }, { id: goal.id })).status,
    ).toBe(204);
    expect(goals.get(goal.id)).toMatchObject({ provider: "claude", model: "opus", planner: { provider: "codex" } });
    expect(jobs.get(goal.plannerJobId!)).toMatchObject({ provider: "codex", effort: "high" });
    expect(audit.timeline({})[0].summary).toBe('Changed the planner to codex for the goal "Goal"');

    expect((await call("clearGoalPlanner", "DELETE", url, undefined, { id: goal.id })).status).toBe(204);
    expect(goals.get(goal.id)).not.toHaveProperty("planner");
    expect(jobs.get(goal.plannerJobId!)).toMatchObject({ provider: "claude", model: "opus" });

    expect((await call("setGoalPlanner", "PUT", url, { provider: "nope" }, { id: goal.id })).status).toBe(400);
    expect((await call("setGoalPlanner", "PUT", url, { provider: "codex" }, { id: randomUUID() })).status).toBe(404);
  }));

test("a planner that is switched off in Settings cannot be chosen, and a settled goal keeps its planner", () =>
  withFactory(async ({ goals, repository, call, settings }) => {
    const goal = goals.create({ repositoryId: repository.id, title: "Goal", provider: "claude" });
    const current = settings.get();
    settings.update({ version: current.version, maxConcurrent: current.maxConcurrent, enabledProviders: ["claude"] });

    const created = await call("createGoal", "POST", "/api/v1/goals", {
      repositoryId: repository.id,
      title: "Other",
      provider: "claude",
      planner: { provider: "codex" },
    });
    expect(created.status).toBe(409);
    expect(
      (await call("setGoalPlanner", "PUT", `/api/v1/goals/${goal.id}/planner`, { provider: "codex" }, { id: goal.id }))
        .status,
    ).toBe(409);

    goals.cancel(goal.id);
    expect(
      (await call("setGoalPlanner", "PUT", `/api/v1/goals/${goal.id}/planner`, { provider: "claude" }, { id: goal.id }))
        .status,
    ).toBe(409);
  }));

test("a goal is created with its own planner through the API", () =>
  withFactory(async ({ goals, jobs, repository, call }) => {
    const response = await call("createGoal", "POST", "/api/v1/goals", {
      repositoryId: repository.id,
      title: "Big",
      provider: "claude",
      planner: { provider: "codex", model: "gpt-x" },
    });
    expect(response.status).toBe(201);
    const { goal } = (await response.json()) as { goal: { id: string; planner: object } };

    expect(goal.planner).toEqual({ provider: "codex", model: "gpt-x" });
    expect(jobs.get(goals.get(goal.id)!.plannerJobId!)).toMatchObject({ provider: "codex", model: "gpt-x" });
  }));

test("a designer run again gets the newest version and the one the person names, without screenshots", () =>
  withFactory(({ goals, repository, claims, workers, path }) => {
    const design = {
      repositoryId: repository.id,
      provider: "claude" as const,
      product: true,
      design: "existing" as const,
    };
    const first = goals.create({ ...design, title: "Shop" });
    const goal = goals.create({ ...design, title: "Plants" });
    const db = openDatabase(path);
    const designs = new DesignStore(db);
    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );

    try {
      expect(claims.claimForCredential(credential, randomUUID())?.plan).toMatchObject({
        goalId: first.id,
        design: "existing",
        designVersions: [],
      });

      // Three earlier runs, each sealed as a version.
      for (const generation of [1, 2, 3]) {
        const planId = Number(
          db
            .prepare("INSERT INTO goal_plans (goal_id, job_id, generation, plan, created_at) VALUES (?, ?, ?, '{}', 1)")
            .run(goal.id, goal.plannerJobId, generation).lastInsertRowid,
        );
        const pack: Record<string, Uint8Array> = {
          "index.html": new TextEncoder().encode(`<p>Version ${generation}</p>`),
          "brief.md": new TextEncoder().encode("#"),
          "flow.md": new TextEncoder().encode("#"),
          "style.md": new TextEncoder().encode("#"),
          "tokens.json": new TextEncoder().encode("{}"),
          "shots/index.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        };
        for (const [file, bytes] of Object.entries(pack)) {
          designs.stage(goal.id, goal.plannerJobId!, generation, file, bytes, 1);
        }
        expect(designs.seal(goal.id, goal.plannerJobId!, generation, planId)).toBe(generation);
      }
      goals.say(goal.id, "Go back to V1 and make the timer bigger.");
      // The lead never speaks for the owner about the design.
      goals.say(goal.id, "Compare with v2.", Date.now(), { by: "lead" });

      const plan = claims.claimForCredential(credential, randomUUID())?.plan;
      expect(plan?.designVersions?.map((entry) => entry.version)).toEqual([3, 1]);
      expect(plan?.designVersions?.[1]?.files.map((file) => file.path)).toEqual([
        "brief.md",
        "flow.md",
        "index.html",
        "style.md",
        "tokens.json",
      ]);
      expect(plan?.designVersions?.[1]?.files.find((file) => file.path === "index.html")?.text).toBe(
        "<p>Version 1</p>",
      );
    } finally {
      db.close();
    }
  }));
