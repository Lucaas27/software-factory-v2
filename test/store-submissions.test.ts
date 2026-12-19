import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { openDatabase } from "../src/storage/database.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { migration } from "../src/storage/migrations/070-store-launch.ts";
import { migration as fixGoal } from "../src/storage/migrations/074-store-fix-goal.ts";
import { migration as blockedNotice } from "../src/storage/migrations/075-store-blocked-notice.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { StoreSubmissionStore } from "../src/storage/store-submissions.ts";
import { actionsSecretNames, isSharedSecret, sharedSecretLabel, TokenStore } from "../src/storage/tokens.ts";

let dir = "";
let path = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-store-submissions-"));
  path = join(dir, "factory.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const hour = 3_600_000;
const t0 = Date.parse("2026-12-18T10:00:00.000Z");
const at = (ms: number) => new Date(t0 + ms).toISOString();
const repo = "repo-1";

test("a submission remembers the goal that fixes its rejection", () => {
  const store = new StoreSubmissionStore(path);
  const row = store.startAuto(repo, "r", "sha", at(0), at(0));

  expect(row?.fixGoalId).toBeNull();
  store.linkFix(row?.id ?? "", "goal-1");

  expect(store.get(row?.id ?? "")?.fixGoalId).toBe("goal-1");
});

test("migrating twice works and keeps the table", () => {
  openDatabase(path).close();
  const db = openDatabase(path);

  expect(db.prepare("SELECT count(*) AS n FROM app_store_submissions").get()).toEqual({ n: 0 });
  expect(db.prepare("SELECT 1 FROM pragma_table_info('goals') WHERE name = 'store_launch'").get()).toBeDefined();
  migration.up(db);
  migration.up(db);
  fixGoal.up(db);
  fixGoal.up(db);
  blockedNotice.up(db);
  blockedNotice.up(db);
  expect(db.prepare("SELECT count(*) AS n FROM app_store_submissions").get()).toEqual({ n: 0 });
  db.close();
});

test("an offer replaces an older offer, and an open submission blocks a new one", () => {
  const store = new StoreSubmissionStore(path);
  const first = store.offer(repo, "r1", "sha1", at(0));
  const second = store.offer(repo, "r2", "sha2", at(1));

  expect(first?.state).toBe("offered");
  expect(second?.state).toBe("offered");
  expect(store.get(first?.id ?? "")?.state).toBe("declined");
  expect(store.tap(second?.id ?? "", at(2), 7)).toBe(true);
  expect(store.offer(repo, "r3", "sha3", at(3))).toBeNull();
  expect(store.startAuto(repo, "r3", "sha3", at(3), at(3))).toBeNull();
  expect(store.offer("repo-2", "r1", "sha1", at(0))).not.toBeNull();
});

test("an automatic start declines an offer and is blocked by an open submission", () => {
  const store = new StoreSubmissionStore(path);
  const offer = store.offer(repo, "r1", "sha1", at(0));
  const auto = store.startAuto(repo, "r2", "sha2", at(5), at(6));

  expect(store.get(offer?.id ?? "")?.state).toBe("declined");
  expect(auto).toMatchObject({ mode: "auto", state: "submitting", afterTime: at(5), dispatchedAt: at(6) });
  expect(store.startAuto(repo, "r3", "sha3", at(7), at(7))).toBeNull();
});

test("a tap works once, and only from an offer", () => {
  const store = new StoreSubmissionStore(path);
  const offer = store.offer(repo, "r1", "sha1", at(0));

  expect(store.tap(offer?.id ?? "", at(1), 4)).toBe(true);
  expect(store.tap(offer?.id ?? "", at(2), 5)).toBe(false);
  expect(store.get(offer?.id ?? "")).toMatchObject({ state: "submitting", dispatchedAt: at(1), commentAfter: 4 });
  expect(store.tap("missing", at(2), 0)).toBe(false);
});

test("declining stamps the time it is given", () => {
  const store = new StoreSubmissionStore(path);
  const offer = store.offer(repo, "r1", "sha1", at(0));

  store.decline(offer?.id ?? "", at(5));

  expect(store.get(offer?.id ?? "")?.updatedAt).toBe(at(5));
});

test("a run that starts clears the failing-since mark, so a day counts failures in a row", () => {
  const store = new StoreSubmissionStore(path);
  const row = store.startAuto(repo, "r", "sha", at(0), at(0));

  store.record(row?.id ?? "", { step: "store", ok: true, state: "in_review" }, at(0));
  store.dispatchFailed(row?.id ?? "", at(hour), 1, at(hour + 1));
  expect(store.get(row?.id ?? "")?.dispatchFailingSince).toBe(at(hour));
  store.dispatched(row?.id ?? "", at(hour + 2), 1, null);

  expect(store.get(row?.id ?? "")?.dispatchFailingSince).toBeNull();
});

test("a declined offer can be replaced and stays out of the open list", () => {
  const store = new StoreSubmissionStore(path);
  const offer = store.offer(repo, "r1", "sha1", at(0));

  store.decline(offer?.id ?? "", at(1));

  expect(store.get(offer?.id ?? "")?.state).toBe("declined");
  expect(store.tap(offer?.id ?? "", at(1), 0)).toBe(false);
  expect(store.offer(repo, "r2", "sha2", at(2))).not.toBeNull();
});

test("a marker moves the row, and a submitted app is in review", () => {
  const store = new StoreSubmissionStore(path);
  const row = store.startAuto(repo, "r1", "sha1", at(0), at(0));
  const id = row?.id ?? "";

  store.record(id, { step: "store", ok: true, state: "waiting_for_build" }, at(1));
  store.record(id, { step: "store", ok: true, state: "waiting_for_build" }, at(2));
  expect(store.get(id)).toMatchObject({ state: "waiting_for_build", tries: 2, nextCheckAt: at(2 + hour) });

  store.record(id, { step: "store", ok: true, state: "submitted", version: "1.0.0", appId: "123" }, at(3));
  expect(store.get(id)).toMatchObject({ state: "in_review", version: "1.0.0", appId: "123" });

  store.record(id, { step: "store", ok: true, state: "in_review" }, at(4));
  expect(store.get(id)).toMatchObject({ state: "in_review", version: "1.0.0", appId: "123" });
  expect(store.everApproved(repo)).toBe(false);

  store.record(id, { step: "store", ok: true, state: "approved" }, at(5));
  expect(store.get(id)).toMatchObject({ state: "approved", nextCheckAt: null });
  expect(store.everApproved(repo)).toBe(true);
  expect(store.latest(repo)?.id).toBe(id);
});

test("rejected, cancelled and failed markers end the row and free the repository", () => {
  const store = new StoreSubmissionStore(path);

  for (const [state, marker] of [
    ["rejected", { step: "store", ok: true, state: "rejected" }],
    ["cancelled", { step: "store", ok: true, state: "cancelled" }],
    ["failed", { step: "store", ok: false, reason: "no key" }],
  ] as const) {
    const row = store.startAuto(repo, "r", "sha", at(0), at(0));
    store.record(row?.id ?? "", marker, at(1));
    expect(store.get(row?.id ?? "")?.state).toBe(state);
  }

  expect(store.latest(repo)).toMatchObject({ state: "failed", reason: "no key" });
});

test("a late marker never reopens a finished row", () => {
  const store = new StoreSubmissionStore(path);
  const row = store.startAuto(repo, "r", "sha", at(0), at(0));

  store.record(row?.id ?? "", { step: "store", ok: true, state: "approved" }, at(1));
  store.record(row?.id ?? "", { step: "store", ok: true, state: "in_review" }, at(2));

  expect(store.get(row?.id ?? "")?.state).toBe("approved");
});

test("due and open list what needs a look", () => {
  const store = new StoreSubmissionStore(path);
  const stuck = store.startAuto("a", "r", "sha", at(0), at(0));
  const fresh = store.startAuto("b", "r", "sha", at(0), at(hour));
  const waiting = store.startAuto("c", "r", "sha", at(0), at(0));
  const review = store.startAuto("d", "r", "sha", at(0), at(0));
  const offered = store.offer("e", "r", "sha", at(0));

  store.record(waiting?.id ?? "", { step: "store", ok: true, state: "waiting_for_build" }, at(0));
  store.record(review?.id ?? "", { step: "store", ok: true, state: "submitted" }, at(0));

  const ids = (now: number) =>
    store
      .due(at(now))
      .map((row) => row.repositoryId)
      .sort();

  expect(ids(hour)).toEqual(["c", "d"]);
  // Older than two hours, not exactly two hours.
  expect(ids(2 * hour)).toEqual(["c", "d"]);
  expect(ids(2 * hour + 1)).toEqual(["a", "c", "d"]);
  expect(ids(3 * hour)).toEqual(["a", "c", "d"]);
  expect(ids(3 * hour + 1)).toEqual(["a", "b", "c", "d"]);
  expect(
    store
      .open()
      .map((row) => row.repositoryId)
      .sort(),
  ).toEqual(["a", "b", "c", "d"]);
  expect(stuck?.state).toBe("submitting");
  expect(fresh?.dispatchedAt).toBe(at(hour));
  expect(offered?.state).toBe("offered");

  store.dispatched(waiting?.id ?? "", at(2 * hour), 9, at(3 * hour));
  expect(store.get(waiting?.id ?? "")).toMatchObject({ dispatchedAt: at(2 * hour), commentAfter: 9 });
  expect(ids(2 * hour + 1)).toEqual(["a", "d"]);
  store.dispatched(review?.id ?? "", at(2 * hour), 9, null);
  expect(ids(3 * hour)).toContain("a");
  expect(ids(3 * hour)).not.toContain("d");
  expect(ids(4 * hour + 1)).toContain("d");
});

test("a row with no next check and no marker comes due two hours after it was sent", () => {
  const store = new StoreSubmissionStore(path);
  const row = store.startAuto(repo, "r", "sha", at(0), at(0));

  store.record(row?.id ?? "", { step: "store", ok: true, state: "in_review" }, at(0));
  store.dispatched(row?.id ?? "", at(hour), 3, null);

  expect(store.due(at(3 * hour)).map((found) => found.id)).toEqual([]);
  expect(store.due(at(3 * hour + 1)).map((found) => found.id)).toEqual([row?.id]);
});

test("a marker of another step leaves the submission unchanged", () => {
  const store = new StoreSubmissionStore(path);
  const row = store.startAuto(repo, "r", "sha", at(0), at(0));
  const before = store.get(row?.id ?? "");

  store.record(row?.id ?? "", { step: "release", ok: false, reason: "health failed" }, at(1));

  expect(store.get(row?.id ?? "")).toEqual(before);
});

test("migration 070 keeps stored tokens and allows the review contact", () => {
  const db = openDatabase(path);
  db.exec(`
    DROP TABLE stored_tokens;
    CREATE TABLE stored_tokens (
      name TEXT PRIMARY KEY CHECK (name IN ('slack_bot', 'expo_read')),
      sealed TEXT NOT NULL,
      hint TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO stored_tokens VALUES ('slack_bot', 'sealed-one', 'aaaa', 111), ('expo_read', 'sealed-two', 'bbbb', 222);
  `);
  expect(() => db.exec("INSERT INTO stored_tokens VALUES ('app_review_contact', 'x', 'y', 1)")).toThrow();

  migration.up(db);
  migration.up(db);

  expect(db.prepare("SELECT name, sealed, hint, updated_at FROM stored_tokens ORDER BY name").all()).toEqual([
    { name: "expo_read", sealed: "sealed-two", hint: "bbbb", updated_at: 222 },
    { name: "slack_bot", sealed: "sealed-one", hint: "aaaa", updated_at: 111 },
  ]);
  db.exec("INSERT INTO stored_tokens VALUES ('app_review_contact', 'x', 'y', 1)");
  db.close();
});

test("the review contact is a shared secret copied as APP_REVIEW_CONTACT", () => {
  const tokens = new TokenStore(path, { secretKey: randomBytes(32) });
  const contact = JSON.stringify({
    firstName: "Ada",
    lastName: "Lovelace Byron",
    phone: "+1 555 0100",
    email: "a@b.c",
  });

  expect(isSharedSecret("app_review_contact")).toBe(true);
  expect(actionsSecretNames.app_review_contact).toBe("APP_REVIEW_CONTACT");
  expect(sharedSecretLabel("app_review_contact")).toBe("App Review contact");
  tokens.set("app_review_contact", contact);
  expect(tokens.read("app_review_contact")).toBe(contact);
  expect(() => tokens.set("app_review_contact", "not json at all")).toThrow();
});

test("the review contact has no hint, whether saved now or before the hint was dropped", () => {
  const tokens = new TokenStore(path, { secretKey: Buffer.alloc(32, 5) });
  const contact = JSON.stringify({ firstName: "Ada", lastName: "L", phone: "+1 555 0100", email: "a@b.c" });
  const hintOfContact = () => tokens.list().find((one) => one.name === "app_review_contact")?.hint;

  expect(tokens.set("app_review_contact", contact)).toMatchObject({ source: "settings", hint: "" });
  // A row saved when the hint was a closing brace.
  const db = openDatabase(path);
  db.prepare("UPDATE stored_tokens SET hint = '}' WHERE name = 'app_review_contact'").run();
  db.close();
  expect(hintOfContact()).toBe("");
  tokens.set("expo", "expo-token-1234");
  expect(tokens.list().find((one) => one.name === "expo")?.hint).toBe("1234");
  tokens.close();
});

test("a goal remembers that it is a store launch", () => {
  const repository = new RepositoryStore(path).create({
    provider: "github",
    owner: "acme",
    name: "app",
    defaultBranch: "main",
  });
  const goals = new GoalStore(path);
  const plain = goals.create({ repositoryId: repository.id, title: "A", provider: "claude" });
  const launch = goals.create({ repositoryId: repository.id, title: "B", provider: "claude", storeLaunch: true });

  expect(plain.storeLaunch).toBeUndefined();
  expect(launch.storeLaunch).toBe(true);
  expect(goals.get(launch.id)?.storeLaunch).toBe(true);
});

test("the production store counts a store run in flight as a running step, until its marker is read", () => {
  const production = new AppProductionStore(path);
  const store = new StoreSubmissionStore(path);
  const row = store.startAuto(repo, "r", "sha", at(0), at(0));

  expect(production.stepRunning(repo)).toBe(true);
  expect(production.stepRunning("other-repo")).toBe(false);
  store.seen(row?.id ?? "", at(1), 3, at(hour));
  expect(production.stepRunning(repo)).toBe(false);
  store.dispatched(row?.id ?? "", at(hour), 3, null);
  expect(production.stepRunning(repo)).toBe(true);
  // A finished row keeps its dispatch time, and no longer counts.
  store.record(row?.id ?? "", { step: "store", ok: true, state: "approved" }, at(2 * hour));
  expect(production.stepRunning(repo)).toBe(false);
  production.close();
  store.close();
});

test("a release or restore tap is refused while a store run is in flight", () => {
  const production = new AppProductionStore(path);
  const store = new StoreSubmissionStore(path);
  const repositories = new RepositoryStore(path);
  const app = repositories.ensure({ provider: "github", owner: "acme", name: "streaks", defaultBranch: "main" }).id;
  const propose = (n: number) =>
    production.propose({
      repositoryId: app,
      goalId: "g",
      sha: `${n}`.repeat(40),
      version: "1.0.0",
      notes: "",
      databaseChange: "none",
      at: at(0),
    });
  production.markSetupStarting(app, "s".repeat(40), at(0));
  production.markSetup(app, true);
  const release = propose(1);
  const row = store.startAuto(app, "r", "sha", at(0), at(0));

  expect(production.tap(release?.id ?? "", at(1))).toBeNull();
  store.seen(row?.id ?? "", at(2), 1, at(hour));
  expect(production.tap(release?.id ?? "", at(3))).not.toBeNull();
  production.close();
  store.close();
  repositories.close();
});
