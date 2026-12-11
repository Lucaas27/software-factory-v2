import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { releaseAutomatically, weeklyAfterMs } from "../src/releases/automatic.ts";
import { ReleasePublishError } from "../src/releases/github.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { openDatabase } from "../src/storage/database.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { ReleaseStore } from "../src/storage/releases.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const day = 24 * 60 * 60 * 1_000;
const now = Date.parse("2026-12-11T12:00:00Z");
let dir = "";
let path = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-auto-release-"));
  path = join(dir, "factory.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(autoRelease = true) {
  const repositories = new RepositoryStore(path);
  const jobs = new JobStore(path);
  const releases = new ReleaseStore(path);
  const audit = new AuditStore(path);
  const db = openDatabase(path);
  const repository = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  repositories.setAutoRelease(repository.id, autoRelease);
  let number = 0;
  const created: { tag: string; notes: string }[] = [];
  const calls = { merged: 0 };
  let failWith: Error | null = null;
  const publisher = {
    merged: async () => {
      calls.merged++;
      return true;
    },
    create: async (_owner: string, _name: string, input: { tag: string; notes: string }) => {
      if (failWith) {
        throw failWith;
      }

      created.push(input);
      return `https://github.com/acme/app/releases/tag/${input.tag}`;
    },
  };

  /** A finished job with a merged pull request, whose last event was `ageDays` ago. */
  const finished = (changeType: "feat" | "fix" | "chore", ageDays: number, state = "done", goalId?: string) => {
    const { job } = jobs.create({
      repositoryId: repository.id,
      title: `${changeType} ${++number}`,
      description: "",
      provider: "claude",
      workerId: null,
      changeType,
    });
    db.prepare("UPDATE jobs SET state = ?, goal_id = ? WHERE id = ?").run(state, goalId ?? null, job.id);
    db.prepare("UPDATE job_events SET created_at = ? WHERE job_id = ?").run(
      new Date(now - ageDays * day).toISOString(),
      job.id,
    );
    db.prepare(`INSERT INTO job_deliveries (job_id, generation, status, branch, pull_request_url, pull_request_number, detail,
      created_at) VALUES (?, 1, 'merged', 'b', ?, ?, 'd', 0)`).run(
      job.id,
      `https://github.com/acme/app/pull/${number}`,
      number,
    );
    return job;
  };
  const goal = (state = "approved") => {
    const id = randomUUID();
    db.prepare(`INSERT INTO goals (id, repository_id, title, description, provider, state, created_at, updated_at)
      VALUES (?, ?, 'Goal', '', 'claude', ?, 0, 0)`).run(id, repository.id, state);
    return id;
  };
  const run = (failures = new Map<string, number>()) =>
    releaseAutomatically({
      repositories,
      releases,
      audit,
      publisher,
      now,
      failures,
    });

  return {
    repository,
    releases,
    audit,
    created,
    calls,
    finished,
    goal,
    run,
    fail: (error: Error | null) => {
      failWith = error;
    },
    close: () => {
      db.close();
      repositories.close();
      jobs.close();
      releases.close();
      audit.close();
    },
  };
}

test("a repository that did not opt in is never released", async () => {
  const f = setup(false);
  const id = f.goal();
  f.finished("feat", 30, "done", id);

  expect(await f.run()).toEqual([]);
  expect(f.created).toEqual([]);
  f.close();
});

test("a finished goal releases right away, once, and the history says the factory did it", async () => {
  const f = setup();
  const id = f.goal();
  f.finished("feat", 0, "done", id);
  f.finished("fix", 0, "done", id);

  expect(await f.run()).toMatchObject([{ outcome: "released", version: "1.0.0", reason: "goal" }]);
  expect(f.created).toHaveLength(1);
  expect(f.created[0].tag).toBe("v1.0.0");
  expect(f.releases.last(f.repository.id)?.version).toBe("1.0.0");
  expect(f.audit.timeline({})[0]).toMatchObject({
    actor: "factory",
    summary: "Released v1.0.0 of acme/app with 2 jobs after a finished goal",
  });
  expect(await f.run()).toEqual([]);
  expect(f.created).toHaveLength(1);
  f.close();
});

test("a goal with a job still unfinished waits, and so do recent loose jobs", async () => {
  const f = setup();
  const id = f.goal();
  f.finished("feat", 0, "done", id);
  f.finished("feat", 0, "working", id);
  f.finished("fix", weeklyAfterMs / day - 1);

  expect(await f.run()).toEqual([]);
  expect(f.created).toEqual([]);
  f.close();
});

test("something that has waited a week is released, even outside a goal", async () => {
  const f = setup();
  f.finished("fix", weeklyAfterMs / day + 0.1);

  expect(await f.run()).toMatchObject([{ outcome: "released", version: "1.0.0", reason: "week" }]);
  expect(f.audit.timeline({})[0].summary).toBe("Released v1.0.0 of acme/app with 1 job after a week");
  f.close();
});

test("only changes that make a version are released, and not-merged pull requests are left out", async () => {
  const f = setup();
  const id = f.goal();
  f.finished("chore", 30, "done", id);

  expect(await f.run()).toEqual([]);
  expect(f.created).toEqual([]);
  f.close();
});

test("a failed release is not retried until the back-off has passed", async () => {
  const f = setup();
  const id = f.goal();
  f.finished("feat", 0, "done", id);
  f.fail(new ReleasePublishError("GitHub refused the release: the tag v1.0.0 probably exists already."));
  const failures = new Map<string, number>();

  expect(await f.run(failures)).toMatchObject([{ outcome: "failed", reason: "goal" }]);
  expect(f.releases.last(f.repository.id)).toBeNull();
  expect(await f.run(failures)).toEqual([]);

  f.fail(null);
  expect(
    await releaseAutomatically({
      repositories: new RepositoryStore(path),
      releases: f.releases,
      audit: f.audit,
      failures,
      now: now + 7 * 60 * 60 * 1_000,
      publisher: {
        merged: async () => true,
        create: async (_o, _n, input) => {
          f.created.push(input);
          return null;
        },
      },
    }),
  ).toMatchObject([{ outcome: "released" }]);
  f.close();
});

test("without a publish token nothing is attempted", async () => {
  const f = setup();
  f.finished("feat", 30);

  expect(
    await releaseAutomatically({
      repositories: new RepositoryStore(path),
      releases: f.releases,
      audit: f.audit,
      publisher: null,
      now,
      failures: new Map(),
    }),
  ).toEqual([]);
  f.close();
});

test("the Repositories setting is saved and listed", () => {
  const repositories = new RepositoryStore(path);
  const first = repositories.ensure({ provider: "github", owner: "acme", name: "a", defaultBranch: "main" });
  repositories.ensure({ provider: "github", owner: "acme", name: "b", defaultBranch: "main" });

  expect(first.autoRelease).toBe(false);
  expect(repositories.setAutoRelease(first.id, true).autoRelease).toBe(true);
  expect(repositories.autoReleasing().map((repository) => repository.name)).toEqual(["a"]);
  expect(repositories.get(first.id)?.autoRelease).toBe(true);
  expect(repositories.setAutoRelease(first.id, false).autoRelease).toBe(false);
  expect(repositories.autoReleasing()).toEqual([]);
  repositories.close();
});

test("automatic releases are switched from the repository settings, and the change is recorded once", async () => {
  const repositories = new RepositoryStore(path);
  const jobs = new JobStore(path);
  const audit = new AuditStore(path);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers: new WorkerCredentialStore(path),
    settings: new SettingsStore(path),
    audit,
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

  expect((await put({ autoRelease: true })).status).toBe(200);
  await put({ autoRelease: true });
  expect(repositories.autoReleasing()).toHaveLength(1);
  await put({ autoRelease: false });
  expect(repositories.autoReleasing()).toHaveLength(0);
  expect(
    audit
      .timeline({})
      .map((entry) => entry.summary)
      .filter((text) => /automatic releases/.test(text)),
  ).toEqual(["Turned off automatic releases for acme/app", "Turned on automatic releases for acme/app"]);
  repositories.close();
  jobs.close();
  audit.close();
});
