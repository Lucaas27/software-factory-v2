import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { openDatabase } from "../src/storage/database.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobNotArchivableError, JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

async function withFactory(run: (factory: ReturnType<typeof open>) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-archive-"));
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
  const app = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const other = repositories.ensure({ provider: "github", owner: "acme", name: "other", defaultBranch: "main" });
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    goals,
    repositories,
    workers,
    settings,
    isIdempotencyConflict: () => false,
  });

  const job = (title: string, state: string, repositoryId = app.id) => {
    const created = jobs.create({ repositoryId, title, description: "", provider: "claude", workerId: null }).job;
    db.prepare("UPDATE jobs SET state = ? WHERE id = ?").run(state, created.id);
    return jobs.get(created.id)!;
  };
  const titles = (archived = false) =>
    jobs
      .list({ archived })
      .jobs.map((item) => item.title)
      .sort();

  return {
    jobs,
    goals,
    admin,
    db,
    job,
    titles,
    appId: app.id,
    otherId: other.id,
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

test("an archived job leaves the list, is found among the archived ones, and can be restored", () =>
  withFactory(({ jobs, job, titles }) => {
    const done = job("Done", "done");
    job("Ready", "ready");

    jobs.setArchived(done.id, true);

    expect(titles()).toEqual(["Ready"]);
    expect(titles(true)).toEqual(["Done"]);
    expect(jobs.get(done.id)).toMatchObject({ archived: true });

    jobs.setArchived(done.id, false);
    expect(titles()).toEqual(["Done", "Ready"]);
  }));

test.each(["queued", "working", "waiting", "ready"])("a %s job cannot be archived", (state) =>
  withFactory(({ jobs, job }) => {
    const active = job("Active", state);

    expect(() => jobs.setArchived(active.id, true)).toThrow(JobNotArchivableError);
  }),
);

test("retrying an archived job brings it back", () =>
  withFactory(({ jobs, job, titles }) => {
    const failed = job("Failed", "failed");
    jobs.setArchived(failed.id, true);

    jobs.transition(failed.id, failed.version, "queued");

    expect(titles()).toEqual(["Failed"]);
  }));

test("archive all takes the done jobs of the chosen repository only", () =>
  withFactory(({ jobs, job, titles, appId, otherId }) => {
    job("Done", "done");
    job("Failed", "failed");
    job("Elsewhere", "done", otherId);

    expect(jobs.archiveDone(appId)).toBe(1);
    expect(titles()).toEqual(["Elsewhere", "Failed"]);
    expect(jobs.archiveDone()).toBe(1);
    expect(titles()).toEqual(["Failed"]);
  }));

test("archiving a finished goal takes its jobs with it, and restoring brings them back", () =>
  withFactory(({ goals, db, titles, appId }) => {
    const goal = goals.create({ repositoryId: appId, title: "Goal", description: "", provider: "claude" });
    db.prepare("UPDATE jobs SET state = 'done' WHERE goal_id = ?").run(goal.id);

    expect(() => goals.setArchived(goal.id, true)).toThrow(JobNotArchivableError);
    goals.cancel(goal.id);
    goals.setArchived(goal.id, true);

    expect(goals.list()).toEqual([]);
    expect(goals.list({ archived: true })).toMatchObject([{ id: goal.id, archived: true }]);
    expect(titles()).toEqual([]);

    goals.setArchived(goal.id, false);
    expect(goals.list()).toHaveLength(1);
    expect(titles()).toHaveLength(1);
  }));

test("the API archives, lists and restores", () =>
  withFactory(async ({ admin, goals, job, appId }) => {
    const done = job("Done", "done");
    job("Also done", "done");
    const goal = goals.create({ repositoryId: appId, title: "Goal", description: "", provider: "claude" });
    goals.cancel(goal.id);
    const get = async (action: "listJobs" | "listGoals", search = "") =>
      (await admin(action, new Request(`https://f.example/api/v1/x${search}`))).json() as Promise<{
        jobs?: { title: string }[];
        goals?: unknown[];
      }>;
    const post = (action: "setJobArchived" | "archiveDoneJobs" | "setGoalArchived", body: object, id?: string) =>
      admin(
        action,
        new Request("https://f.example/api/v1/x", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        { id },
      );

    expect((await post("setJobArchived", { archived: true }, done.id)).status).toBe(204);
    expect((await get("listJobs", "?archived=true")).jobs).toMatchObject([{ title: "Done" }]);
    expect(await (await post("archiveDoneJobs", {})).json()).toEqual({ archived: 1 });
    expect((await post("setGoalArchived", { archived: true }, goal.id)).status).toBe(204);
    expect((await get("listGoals")).goals).toEqual([]);
    expect((await get("listGoals", "?archived=true")).goals).toHaveLength(1);
  }));
