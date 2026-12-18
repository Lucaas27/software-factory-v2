import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { releaseAutomatically } from "../src/releases/automatic.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { openDatabase } from "../src/storage/database.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { currentVersion } from "../src/storage/migrations/index.ts";
import { ReleaseStore } from "../src/storage/releases.ts";
import { AppRepositoryAutoReleaseError, RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const sha = (n: number) => String(n).repeat(40).slice(0, 40);
const t0 = "2026-12-18T10:00:00.000Z";
const t1 = "2026-12-18T11:00:00.000Z";
let dir = "";
let path = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-app-production-"));
  path = join(dir, "factory.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup() {
  const repositories = new RepositoryStore(path);
  const apps = new AppReleaseStore(path);
  const store = new AppProductionStore(path);
  const app = repositories.ensure({ provider: "github", owner: "acme", name: "streaks", defaultBranch: "main" });
  apps.markApp(app.id);
  const release = (goalId: string, n = 1) => ({
    repositoryId: app.id,
    goalId,
    sha: sha(n),
    version: "1.0.0",
    notes: "- add streaks",
    databaseChange: "Adds a table.",
    at: t0,
  });

  return {
    repositories,
    apps,
    store,
    app,
    release,
    close() {
      store.close();
      apps.close();
      repositories.close();
    },
  };
}

test("setup starts once, is recorded with the sha, and ends done or failed", () => {
  const f = setup();

  expect(f.store.production(f.app.id)).toEqual({
    setupState: "none",
    setupSha: null,
    setupStartedAt: null,
    setupAfter: 0,
    apiUrl: null,
    webUrl: null,
    databaseId: null,
  });
  expect(f.store.markSetupStarting(f.app.id, sha(1), t0)).toBe(true);
  expect(f.store.markSetupStarting(f.app.id, sha(2), t1)).toBe(false);
  expect(f.store.production(f.app.id)).toEqual({
    setupState: "starting",
    setupSha: sha(1),
    setupStartedAt: t0,
    setupAfter: 0,
    apiUrl: null,
    webUrl: null,
    databaseId: null,
  });
  expect(f.store.open().setups).toHaveLength(1);

  f.store.markSetup(f.app.id, false);
  expect(f.store.production(f.app.id).setupState).toBe("failed");
  expect(f.store.open().setups).toEqual([]);
  // A failed setup can be tapped again, with the new sha.
  expect(f.store.markSetupStarting(f.app.id, sha(3), t1)).toBe(true);
  expect(f.store.production(f.app.id)).toMatchObject({ setupState: "starting", setupSha: sha(3) });
  f.store.markSetup(f.app.id, true);
  expect(f.store.production(f.app.id).setupState).toBe("done");
  expect(f.store.markSetupStarting(f.app.id, sha(4), t1)).toBe(false);
  // A result with nothing running changes nothing.
  f.store.markSetup(f.app.id, false);
  expect(f.store.production(f.app.id).setupState).toBe("done");
  f.close();
});

test("a commit gets one proposal, in any state, and a new one supersedes the open ones of the repository", () => {
  const f = setup();
  const first = f.store.propose(f.release("g1", 1));

  expect(first).toMatchObject({ state: "proposed", restoreState: "none", sha: sha(1), deployed: null });
  expect(f.store.propose(f.release("g2", 1))).toBeNull();
  expect(f.store.hasSha(f.app.id, sha(1))).toBe(true);
  expect(f.store.hasSha(f.app.id, sha(2))).toBe(false);
  const second = f.store.propose(f.release("g1", 2));
  expect(second?.state).toBe("proposed");
  expect(f.store.get(first?.id ?? "")?.state).toBe("superseded");
  // A superseded commit is still never proposed again.
  expect(f.store.propose(f.release("g3", 1))).toBeNull();
  f.close();
});

test("done goals: the first look is a baseline, later ones trigger, and a goal is recorded once", () => {
  const f = setup();
  const at = (n: number) => Date.parse(t0) + n;

  f.store.recordDoneGoals(f.app.id, [], at(0));
  expect(f.store.triggerGoal(f.app.id)).toBeNull();
  f.store.recordDoneGoals(f.app.id, ["g1"], at(10));
  f.store.recordDoneGoals(f.app.id, ["g1", "g2"], at(20));
  expect(f.store.triggerGoal(f.app.id)).toEqual({ goalId: "g2", seenAt: at(20) });

  // Goals seen at or before the newest proposal's time have had their say.
  f.store.propose({ ...f.release("g2", 1), at: new Date(at(20)).toISOString() });
  expect(f.store.triggerGoal(f.app.id)).toBeNull();
  f.store.recordDoneGoals(f.app.id, ["g1", "g2", "g3"], at(30));
  expect(f.store.triggerGoal(f.app.id)).toEqual({ goalId: "g3", seenAt: at(30) });

  // A repository first seen with done goals records them as baseline.
  const other = f.repositories.ensure({ provider: "github", owner: "acme", name: "other", defaultBranch: "main" });
  f.store.recordDoneGoals(other.id, ["old"], at(40));
  expect(f.store.triggerGoal(other.id)).toBeNull();
  f.close();
});

test("a tap works once, from proposed only", () => {
  const f = setup();
  const proposal = f.store.propose(f.release("g1"));
  const id = proposal?.id ?? "";

  expect(f.store.tap(id, t1)).toMatchObject({ state: "releasing", tappedAt: t1 });
  expect(f.store.tap(id, t1)).toBeNull();
  expect(f.store.open().releases.map((row) => row.id)).toEqual([id]);

  const declined = f.store.propose(f.release("g2", 2));
  f.store.decline(declined?.id ?? "");
  expect(f.store.get(declined?.id ?? "")?.state).toBe("declined");
  expect(f.store.tap(declined?.id ?? "", t1)).toBeNull();
  // Declining a release that is already running changes nothing.
  f.store.decline(id);
  expect(f.store.get(id)?.state).toBe("releasing");
  expect(f.store.tap("missing", t1)).toBeNull();
  f.close();
});

test("finish records the marker's fields and picks the state", () => {
  const f = setup();
  const run = (goal: string, n: number, result: Parameters<AppProductionStore["finish"]>[1]) => {
    const row = f.store.propose(f.release(goal, n));
    f.store.tap(row?.id ?? "", t0);
    f.store.finish(row?.id ?? "", result, t1);

    return f.store.get(row?.id ?? "");
  };

  expect(
    run("g1", 1, {
      ok: true,
      kind: "update",
      deployed: true,
      bookmark: "0000-abc",
      bookmarkAt: "2026-12-18T10:30:00.000Z",
    }),
  ).toMatchObject({
    state: "released",
    kind: "update",
    deployed: true,
    bookmark: "0000-abc",
    bookmarkAt: "2026-12-18T10:30:00.000Z",
    finishedAt: t1,
  });
  expect(
    run("g2", 2, { ok: false, kind: "none", rolledBack: true, deployed: false, reason: "health failed" }),
  ).toMatchObject({
    state: "rolled_back",
    deployed: false,
    reason: "health failed",
  });
  // The phone failed after a passing check: live with a warning, not failed.
  expect(run("g3", 3, { ok: false, kind: "none", deployed: true, reason: "phone failed" })).toMatchObject({
    state: "released",
    deployed: true,
    reason: "phone failed",
  });
  expect(run("g4", 4, { ok: false, reason: "migration failed" })).toMatchObject({ state: "failed", deployed: null });
  f.close();
});

test("finish applies only to a release that is running, once", () => {
  const f = setup();
  const proposal = f.store.propose(f.release("g1"));
  const id = proposal?.id ?? "";

  f.store.finish(id, { ok: true }, t1);
  expect(f.store.get(id)?.state).toBe("proposed");
  f.store.tap(id, t0);
  f.store.finish(id, { ok: true }, t1);
  f.store.finish(id, { ok: false, reason: "later" }, t1);
  expect(f.store.get(id)).toMatchObject({ state: "released", reason: null });
  expect(f.store.open().releases).toEqual([]);
  f.close();
});

test("the last released release is the newest one that went live", () => {
  const f = setup();

  expect(f.store.lastReleased(f.app.id)).toBeNull();
  const done = (goal: string, n: number, at: string, ok: boolean) => {
    const row = f.store.propose(f.release(goal, n));
    f.store.tap(row?.id ?? "", at);
    f.store.finish(row?.id ?? "", ok ? { ok: true } : { ok: false, rolledBack: true }, at);

    return row?.id;
  };
  done("g1", 1, "2026-12-18T10:00:00.000Z", true);
  const second = done("g2", 2, "2026-12-18T12:00:00.000Z", true);
  done("g3", 3, "2026-12-18T13:00:00.000Z", false);

  expect(f.store.lastReleased(f.app.id)?.id).toBe(second);
  f.close();
});

test("a restore uses only the bookmark stored from the release's own marker, and only when offered", () => {
  const f = setup();
  const row = f.store.propose(f.release("g1"));
  const id = row?.id ?? "";

  expect(f.store.startRestore(id, t1)).toBeNull();
  f.store.tap(id, t0);
  // No bookmark was recorded, so nothing can be offered.
  f.store.finish(id, { ok: false, reason: "failed before migrating" }, t1);
  expect(f.store.startRestore(id, t1)).toBeNull();

  const other = f.store.propose(f.release("g2", 2));
  const otherId = other?.id ?? "";
  f.store.tap(otherId, t0);
  f.store.finish(
    otherId,
    { ok: false, rolledBack: true, bookmark: "0000-abc", bookmarkAt: "2026-12-18T10:30:00.000Z" },
    t1,
  );
  // Finishing a release that was put back offers the restore.
  expect(f.store.get(otherId)?.restoreState).toBe("offered");

  expect(f.store.startRestore(otherId, t1)).toEqual({ bookmark: "0000-abc", sha: sha(2) });
  expect(f.store.get(otherId)).toMatchObject({ restoreState: "restoring", restoreStartedAt: t1 });
  // A second tap gets nothing.
  expect(f.store.startRestore(otherId, t1)).toBeNull();
  expect(f.store.open().releases.map((r) => r.id)).toEqual([otherId]);
  f.store.finishRestore(otherId, true);
  expect(f.store.get(otherId)?.restoreState).toBe("restored");
  expect(f.store.open().releases).toEqual([]);
  f.close();
});

test("a failed restore is recorded as failed", () => {
  const f = setup();
  const id = f.store.propose(f.release("g1"))?.id ?? "";
  f.store.tap(id, t0);
  f.store.finish(id, { ok: false, deployed: false, bookmark: "0000-abc", bookmarkAt: "2026-12-18T10:30:00.000Z" }, t1);
  f.store.finishRestore(id, true);
  expect(f.store.get(id)?.restoreState).toBe("offered");
  f.store.startRestore(id, t1);
  f.store.finishRestore(id, false);
  expect(f.store.get(id)?.restoreState).toBe("failed");
  f.close();
});

test("migration 068 upgrades a version 67 database, keeps rows, and runs twice without harm", () => {
  const old = openDatabase(path);
  old.exec(`
    INSERT INTO repositories (id, provider, owner, name, default_branch, created_at)
      VALUES ('r1', 'github', 'acme', 'old', 'main', '2026-12-01T00:00:00.000Z');
    DROP TABLE app_goals_done;
    DROP TABLE app_production_releases;
    DROP TABLE app_production;
    ALTER TABLE repositories DROP COLUMN last_ok_sha;
    ALTER TABLE repositories DROP COLUMN last_ok_at;
    ALTER TABLE repositories DROP COLUMN last_failed_at;
    PRAGMA user_version = 67;
  `);
  expect(
    old.prepare("SELECT 1 FROM pragma_table_info('repositories') WHERE name = 'last_ok_sha'").get(),
  ).toBeUndefined();
  old.close();

  const first = openDatabase(path);
  expect(first.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: currentVersion });
  expect(
    first.prepare("SELECT last_ok_sha, last_ok_at, last_failed_at FROM repositories WHERE id = 'r1'").get(),
  ).toMatchObject({
    last_ok_sha: null,
    last_ok_at: null,
    last_failed_at: null,
  });
  first.exec("INSERT INTO app_production (repository_id, setup_state) VALUES ('r1', 'none')");
  first.exec("PRAGMA user_version = 67");
  first.close();

  // From 67 again: everything exists, so nothing is added or dropped twice.
  const second = openDatabase(path);
  expect(second.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: currentVersion });
  expect(second.prepare("SELECT repository_id FROM app_production").all()).toHaveLength(1);
  expect(second.prepare("SELECT name FROM repositories").all()).toHaveLength(1);
  second.close();
});

test("an app repository refuses the automatic release setting, and turning it off is allowed", () => {
  const f = setup();
  const plain = f.repositories.ensure({ provider: "github", owner: "acme", name: "plain", defaultBranch: "main" });

  expect(() => f.repositories.setAutoRelease(f.app.id, true)).toThrow(AppRepositoryAutoReleaseError);
  expect(f.repositories.get(f.app.id)?.autoRelease).toBe(false);
  expect(f.repositories.setAutoRelease(f.app.id, false).autoRelease).toBe(false);
  expect(f.repositories.setAutoRelease(plain.id, true).autoRelease).toBe(true);
  expect(f.repositories.autoReleasing().map((repository) => repository.name)).toEqual(["plain"]);
  f.close();
});

test("automatic releases never pick an app repository, even with the column set", async () => {
  const f = setup();
  const db = openDatabase(path);
  db.prepare("UPDATE repositories SET auto_release = 1 WHERE id = ?").run(f.app.id);
  db.close();
  const releases = new ReleaseStore(path);
  const created: string[] = [];

  expect(f.repositories.autoReleasing()).toEqual([]);
  expect(
    await releaseAutomatically({
      repositories: f.repositories,
      releases,
      publisher: {
        merged: async () => true,
        create: async (_owner: string, _name: string, input: { tag: string }) => {
          created.push(input.tag);
          return "https://example.test";
        },
      },
      now: Date.now() + 30 * 24 * 60 * 60 * 1_000,
      failures: new Map(),
    }),
  ).toEqual([]);
  expect(created).toEqual([]);
  releases.close();
  f.close();
});

test("the dashboard answers 409 with a plain message when an app repository is set to release automatically", async () => {
  const f = setup();
  const jobs = new JobStore(path);
  const audit = new AuditStore(path);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories: f.repositories,
    workers: new WorkerCredentialStore(path),
    settings: new SettingsStore(path),
    audit,
    isIdempotencyConflict: () => false,
  });
  const put = (body: object) =>
    admin(
      "putRepository",
      new Request("https://f.example/api/v1/repositories/github/acme/streaks", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ defaultBranch: "main", ...body }),
      }),
      { provider: "github", owner: "acme", name: "streaks" },
    );

  const refused = await put({ autoRelease: true });

  expect(refused.status).toBe(409);
  expect(JSON.stringify(await refused.json())).toMatch(/release.*Slack|Slack.*release/i);
  expect(f.repositories.autoReleasing()).toEqual([]);
  expect((await put({ autoRelease: false })).status).toBe(200);
  jobs.close();
  audit.close();
  f.close();
});

test("doneGoalIds lists only the repository's done goals", () => {
  const f = setup();
  const goals = new GoalStore(path);
  const jobs = new JobStore(path);
  const make = (title: string) => goals.create({ repositoryId: f.app.id, title, description: "d", provider: "claude" });
  const done = make("done");
  const running = make("running");
  make("draft");
  const db = openDatabase(path);
  db.prepare("UPDATE goals SET state = 'approved' WHERE id IN (?, ?)").run(done.id, running.id);
  for (const [goal, state] of [
    [done.id, "done"],
    [running.id, "queued"],
  ] as const) {
    const { job } = jobs.create({
      repositoryId: f.app.id,
      title: "t",
      description: "",
      provider: "claude",
      workerId: null,
    });
    db.prepare("UPDATE jobs SET state = ?, goal_id = ? WHERE id = ?").run(state, goal, job.id);
  }

  expect(goals.doneGoalIds(f.app.id)).toEqual([done.id]);
  expect(goals.doneGoalIds("11111111-1111-4111-8111-111111111111")).toEqual([]);
  db.close();
  jobs.close();
  goals.close();
  f.close();
});

test("a release that could not be started goes back to proposed, only while no marker was recorded", () => {
  const f = setup();
  const id = f.store.propose(f.release("g1"))?.id ?? "";

  // Not tapped yet: nothing to put back.
  expect(f.store.untap(id)).toBe(false);
  f.store.tap(id, t1);
  expect(f.store.untap(id)).toBe(true);
  expect(f.store.get(id)).toMatchObject({ state: "proposed", tappedAt: null });
  expect(f.store.tap(id, t1)).not.toBeNull();
  f.store.finish(id, { ok: true, kind: "none" }, t1);
  expect(f.store.untap(id)).toBe(false);
  expect(f.store.get(id)?.state).toBe("released");
  f.close();
});

test("a restore that could not be started is offered again, and a setup that could not be started is undone", () => {
  const f = setup();
  const id = f.store.propose(f.release("g1"))?.id ?? "";
  f.store.tap(id, t0);
  f.store.finish(id, { ok: false, deployed: false, bookmark: "0000-abc", bookmarkAt: t0 }, t1);
  expect(f.store.cancelRestore(id)).toBe(false);
  f.store.startRestore(id, t1);
  expect(f.store.cancelRestore(id)).toBe(true);
  expect(f.store.get(id)?.restoreState).toBe("offered");
  expect(f.store.startRestore(id, t1)).toEqual({ bookmark: "0000-abc", sha: sha(1) });
  f.store.finishRestore(id, true);
  expect(f.store.cancelRestore(id)).toBe(false);

  expect(f.store.markSetupStarting(f.app.id, sha(3), t0)).toBe(true);
  expect(f.store.cancelSetup(f.app.id, sha(4))).toBe(false);
  expect(f.store.cancelSetup(f.app.id, sha(3))).toBe(true);
  expect(f.store.production(f.app.id)).toMatchObject({ setupState: "none", setupSha: null });
  expect(f.store.markSetupStarting(f.app.id, sha(5), t1)).toBe(true);
  f.store.markSetup(f.app.id, true);
  expect(f.store.cancelSetup(f.app.id, sha(5))).toBe(false);
  f.close();
});

// One production step at a time per repository.
function offered(f: ReturnType<typeof setup>, n: number) {
  const id = f.store.propose(f.release(`g${n}`, n))?.id ?? "";
  f.store.tap(id, t0);
  f.store.finish(id, { ok: false, rolledBack: true, deployed: false, bookmark: `0000-b${n}`, bookmarkAt: t0 }, t1);

  return id;
}

test("a release cannot be tapped while another release of the repository is releasing", () => {
  const f = setup();
  const first = f.store.propose(f.release("g1", 1))?.id ?? "";
  f.store.tap(first, t0);
  const second = f.store.propose(f.release("g2", 2))?.id ?? "";

  expect(f.store.tap(second, t1)).toBeNull();
  expect(f.store.get(second)).toMatchObject({ state: "proposed", tappedAt: null });
  f.store.finish(first, { ok: true, kind: "none" }, t1);
  expect(f.store.tap(second, t1)).toMatchObject({ state: "releasing" });
  f.close();
});

test("another repository's release does not hold a tap back", () => {
  const f = setup();
  const other = f.repositories.ensure({ provider: "github", owner: "acme", name: "notes", defaultBranch: "main" });
  f.apps.markApp(other.id);
  const first = f.store.propose(f.release("g1", 1))?.id ?? "";
  f.store.tap(first, t0);
  const there = f.store.propose({ ...f.release("g2", 2), repositoryId: other.id })?.id ?? "";

  expect(f.store.tap(there, t1)).toMatchObject({ state: "releasing" });
  f.close();
});

test("a release cannot be tapped while a restore runs, or while setup is starting", () => {
  const f = setup();
  const failed = offered(f, 1);
  expect(f.store.startRestore(failed, t1)).not.toBeNull();
  const next = f.store.propose(f.release("g2", 2))?.id ?? "";
  expect(f.store.tap(next, t1)).toBeNull();
  f.store.finishRestore(failed, true);
  expect(f.store.tap(next, t1)).not.toBeNull();
  f.store.finish(next, { ok: true, kind: "none" }, t1);

  const third = f.store.propose(f.release("g3", 3))?.id ?? "";
  expect(f.store.markSetupStarting(f.app.id, sha(7), t1)).toBe(true);
  expect(f.store.tap(third, t1)).toBeNull();
  f.store.markSetup(f.app.id, true);
  expect(f.store.tap(third, t1)).not.toBeNull();
  f.close();
});

test("a restore cannot start while a release is releasing or a restore is running", () => {
  const f = setup();
  const first = offered(f, 1);
  // A release of this repository is running (forced here, as if the offer had been left over).
  const second = f.store.propose(f.release("g2", 2))?.id ?? "";
  const db = openDatabase(path);
  db.prepare("UPDATE app_production_releases SET state = 'releasing' WHERE id = ?").run(second);
  expect(f.store.startRestore(first, t1)).toBeNull();
  expect(f.store.get(first)?.restoreState).toBe("offered");
  db.prepare("UPDATE app_production_releases SET state = 'proposed' WHERE id = ?").run(second);
  expect(f.store.startRestore(first, t1)).not.toBeNull();
  db.close();
  f.close();
});

test("tapping a newer release withdraws the older restore offers, and a restore refuses after a later tap", () => {
  const f = setup();
  const old = offered(f, 1);
  const newer = f.store.propose(f.release("g2", 2))?.id ?? "";
  f.store.tap(newer, "2026-12-18T12:00:00.000Z");
  expect(f.store.get(old)?.restoreState).toBe("none");
  expect(f.store.startRestore(old, t1)).toBeNull();
  f.store.finish(newer, { ok: true, kind: "none" }, t1);

  // Even if the offer were back, a release tapped later blocks the restore.
  const db = openDatabase(path);
  db.prepare("UPDATE app_production_releases SET restore_state = 'offered' WHERE id = ?").run(old);
  db.close();
  expect(f.store.startRestore(old, t1)).toBeNull();
  f.close();
});

test("finish offers the restore in the same statement, only when rolled back or nothing was deployed", () => {
  const f = setup();
  const run = (n: number, result: Parameters<AppProductionStore["finish"]>[1]) => {
    const id = f.store.propose(f.release(`g${n}`, n))?.id ?? "";
    f.store.tap(id, t0);
    f.store.finish(id, result, t1);

    return f.store.get(id)?.restoreState;
  };
  const mark = { bookmark: "0000-abc", bookmarkAt: t0 };

  expect(run(1, { ok: false, rolledBack: true, deployed: false, ...mark })).toBe("offered");
  expect(run(2, { ok: false, rolledBack: false, deployed: true, ...mark })).toBe("none");
  expect(run(3, { ok: false, deployed: false, ...mark })).toBe("offered");
  expect(run(4, { ok: false, rolledBack: false, deployed: false, ...mark })).toBe("offered");
  expect(run(5, { ok: false, deployed: false })).toBe("none");
  expect(run(6, { ok: true, kind: "none", deployed: true, ...mark })).toBe("none");
  f.close();
});

test("a release that could not be started becomes superseded when a newer proposal exists", () => {
  const f = setup();
  const first = f.store.propose(f.release("g1", 1))?.id ?? "";
  f.store.tap(first, t0);
  f.store.propose(f.release("g2", 2));
  expect(f.store.untap(first)).toBe(true);
  expect(f.store.get(first)).toMatchObject({ state: "superseded", tappedAt: null });
  f.close();
});
