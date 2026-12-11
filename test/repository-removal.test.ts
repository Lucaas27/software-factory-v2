import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { openDatabase } from "../src/storage/database.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryBusyError, RepositoryRemovedError, RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const input = { provider: "github" as const, owner: "acme", name: "app", defaultBranch: "main" };

async function withFactory(run: (factory: ReturnType<typeof open>) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-removal-"));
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
  const goals = new GoalStore(path);
  const repositories = new RepositoryStore(path);
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);
  const db = openDatabase(path);
  const repository = repositories.ensure(input);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    goals,
    repositories,
    workers,
    settings,
    isIdempotencyConflict: () => false,
  });
  const base = { repositoryId: repository.id, description: "", provider: "claude" as const, workerId: null };
  const job = (title: string, state: string) => {
    const created = jobs.create({ ...base, title }).job;
    db.prepare("UPDATE jobs SET state = ? WHERE id = ?").run(state, created.id);
    return jobs.get(created.id)!;
  };

  return {
    jobs,
    goals,
    repositories,
    repository,
    admin,
    db,
    job,
    base,
    close: () => {
      db.close();
      settings.close();
      workers.close();
      repositories.close();
      goals.close();
      jobs.close();
    },
  };
}

test.each(["queued", "working", "ready"])("a repository with a %s job cannot be removed", (state) =>
  withFactory(({ repositories, repository, job }) => {
    job("Unfinished", state);

    expect(() => repositories.remove(repository.id)).toThrow(RepositoryBusyError);
    expect(repositories.list()).toHaveLength(1);
  }),
);

test("a removed repository leaves the lists, and its finished work is archived, not deleted", () =>
  withFactory(({ jobs, goals, repositories, repository, job, db }) => {
    job("Done", "done");
    job("Failed", "failed");
    const goal = goals.create({ repositoryId: repository.id, title: "Goal", description: "", provider: "claude" });
    // The goal's planner job, which is the only one still queued.
    db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(goal.plannerJobId);

    repositories.remove(repository.id);

    expect(repositories.list()).toEqual([]);
    expect(repositories.listPage().repositories).toEqual([]);
    expect(repositories.find(input)).toBeNull();
    expect(jobs.list().jobs).toEqual([]);
    expect(jobs.list({ archived: true }).jobs).toHaveLength(3);
    expect(goals.list()).toEqual([]);
    expect(goals.list({ archived: true })).toMatchObject([{ progress: "cancelled" }]);
  }));

test("nothing new can run for a removed repository until it is added again", () =>
  withFactory(({ jobs, goals, repositories, repository, job, base }) => {
    const failed = job("Failed", "failed");
    repositories.remove(repository.id);

    expect(() => jobs.create({ ...base, title: "New" })).toThrow(RepositoryRemovedError);
    expect(() => jobs.transition(failed.id, failed.version, "queued")).toThrow(RepositoryRemovedError);
    expect(() =>
      goals.create({ repositoryId: repository.id, title: "G", description: "", provider: "claude" }),
    ).toThrow(RepositoryRemovedError);

    const again = repositories.ensure({ ...input, defaultBranch: "develop" });
    expect(again).toMatchObject({ id: repository.id, defaultBranch: "develop", enabled: true });
    expect(() => jobs.create({ ...base, title: "New" })).not.toThrow();
  }));

test("the API removes a repository, and says why when it cannot", () =>
  withFactory(async ({ admin, job, db }) => {
    const remove = () =>
      admin(
        "removeRepository",
        new Request("https://f.example/api/v1/repositories/github/acme/app", { method: "DELETE" }),
        { provider: "github", owner: "acme", name: "app" },
      );
    job("Waiting", "queued");

    const refused = await remove();
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).toContain("1 unfinished job");

    db.prepare("UPDATE jobs SET state = 'done'").run();
    expect((await remove()).status).toBe(204);
    expect((await remove()).status).toBe(404);
  }));
