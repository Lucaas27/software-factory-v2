import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

async function withFactory(run: (factory: ReturnType<typeof open>) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-agent-change-"));
  const factory = open(join(dir, "factory.sqlite"));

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
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    goals,
    isIdempotencyConflict: () => false,
  });
  const { credential } = workers.redeemEnrollment(
    workers.issueEnrollment({ name: "w", providers: ["claude", "codex"] }).token,
  );
  const repository = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const job = () =>
    jobs.create({
      repositoryId: repository.id,
      title: "Task",
      description: "",
      provider: "claude",
      workerId: null,
      model: "opus",
    }).job;
  const claim = () => claims.claimForCredential(credential, randomUUID(), ["claude", "codex"])!;
  const change = (action: "setJobAgent" | "setGoalAgent", id: string, body: object) =>
    admin(
      action,
      new Request(`https://f.example/api/v1/x/${id}/agent`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { id },
    );

  return {
    jobs,
    goals,
    repository,
    job,
    claim,
    change,
    close: () => {
      goals.close();
      settings.close();
      repositories.close();
      workers.close();
      claims.close();
      jobs.close();
    },
  };
}

test("a waiting job can be given another agent or model, and runs with it", () =>
  withFactory(async ({ jobs, job, claim, change }) => {
    const { id } = job();

    expect((await change("setJobAgent", id, { provider: "claude", model: "haiku", effort: "low" })).status).toBe(204);
    expect(jobs.get(id)).toMatchObject({ provider: "claude", model: "haiku", effort: "low" });

    expect((await change("setJobAgent", id, { provider: "codex" })).status).toBe(204);
    const changed = claim().job;
    expect(changed).toMatchObject({ id, provider: "codex" });
    expect(changed).not.toHaveProperty("model");
    expect(changed).not.toHaveProperty("effort");
  }));

test("a running job keeps its agent", () =>
  withFactory(async ({ jobs, job, claim, change }) => {
    const { id } = job();

    expect((await change("setJobAgent", id, { provider: "codex", model: "--help" })).status).toBe(400);
    claim();
    expect((await change("setJobAgent", id, { provider: "codex" })).status).toBe(409);
    expect(jobs.get(id)).toMatchObject({ provider: "claude", model: "opus" });
    expect((await change("setJobAgent", randomUUID(), { provider: "codex" })).status).toBe(404);
  }));

test("changing a draft goal's agent changes its planner and the jobs it will create", () =>
  withFactory(async ({ jobs, goals, repository, change }) => {
    const goal = goals.create({ repositoryId: repository.id, title: "Goal", provider: "claude", model: "opus" });

    expect((await change("setGoalAgent", goal.id, { provider: "codex" })).status).toBe(204);
    expect(goals.get(goal.id)).toMatchObject({ provider: "codex" });
    expect(goals.get(goal.id)).not.toHaveProperty("model", "opus");
    expect(jobs.get(goal.plannerJobId!)).toMatchObject({ provider: "codex" });
    expect(jobs.get(goal.plannerJobId!)).not.toHaveProperty("model");

    goals.cancel(goal.id);
    expect((await change("setGoalAgent", goal.id, { provider: "claude" })).status).toBe(409);
  }));
