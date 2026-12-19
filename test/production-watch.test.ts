import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { watchProduction } from "../src/server/production-watch.ts";
import { restoreOfferMessage } from "../src/slack/messages.ts";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SlackStore } from "../src/storage/slack.ts";

const sha = (n: number) => String(n).repeat(40).slice(0, 40);
const t0 = Date.parse("2026-12-18T10:00:00.000Z");
const minute = 60_000;
const at = (offset: number) => new Date(t0 + offset * minute).toISOString();
const bot = "github-actions[bot]";
let dir = "";
let path = "";
const closers: (() => void)[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-production-watch-"));
  path = join(dir, "factory.sqlite");
});
afterEach(() => {
  for (const close of closers.splice(0)) close();
  rmSync(dir, { recursive: true, force: true });
});

const marker = (value: object) => `<!-- factory-production ${JSON.stringify(value)} -->`;

function world() {
  const repositories = new RepositoryStore(path);
  const apps = new AppReleaseStore(path);
  const store = new AppProductionStore(path);
  const slack = new SlackStore(path);
  closers.push(() => {
    for (const one of [store, slack, apps, repositories]) one.close();
  });
  const make = (name: string) => {
    const repository = repositories.ensure({ provider: "github", owner: "acme", name, defaultBranch: "main" });
    apps.markApp(repository.id);

    return repository;
  };
  const app = make("streaks");
  const comments = new Map<string, { id?: number; author: string; bot?: boolean; body: string }[]>();
  const posts: { text: string; blocks: unknown }[] = [];
  const tags: { owner: string; name: string; tag: string; target: string; notes: string }[] = [];
  const state = { now: t0, postFails: false, tagFails: false, commentsFail: new Set<string>() };
  const followed: { id: string; ok: boolean; kind: string | null; proposedAt: string; tappedAt: string | null }[] = [];
  const after = { fails: false };
  const say = (target: string, body: string, options: { bot?: boolean; author?: string } = {}) =>
    comments.set(target, [
      ...(comments.get(target) ?? []),
      { id: (comments.get(target)?.length ?? 0) + 1, author: options.author ?? bot, bot: options.bot ?? true, body },
    ]);
  const round = () =>
    watchProduction({
      production: store,
      repositories,
      github: {
        comments: async (_owner, name, commit) => {
          if (state.commentsFail.has(name)) throw new Error("boom");
          return comments.get(`${name}:${commit}`) ?? [];
        },
      },
      releases: {
        create: async (owner, name, input) => {
          if (state.tagFails) throw new Error("no");
          tags.push({ owner, name, tag: input.tag, target: input.target, notes: input.notes });
          return null;
        },
      },
      post: async (message) => {
        if (state.postFails) throw new Error("slack down");
        posts.push(message);
      },
      afterRelease: async (release) => {
        followed.push(release);
        if (after.fails) throw new Error("follow-up broke");
      },
      now: () => state.now,
    });
  // A release the owner tapped, waiting for its marker.
  const tapped = (n = 1, repository = app, version = "1.2.0") => {
    const release = store.propose({
      repositoryId: repository.id,
      goalId: "g1",
      sha: sha(n),
      version,
      notes: "### Features\n* add streaks\n",
      databaseChange: "No database change.",
      at: at(-10),
    })!;
    store.tap(release.id, at(0));

    return release;
  };
  const marked = (release: { sha: string }, value: object, repository = app, options = {}) =>
    say(`${repository.name}:${release.sha}`, marker(value), options);
  const shown = () => posts.map((post) => JSON.stringify(post)).join("\n");

  return {
    repositories,
    store,
    slack,
    app,
    make,
    say,
    round,
    tapped,
    marked,
    posts,
    tags,
    state,
    comments,
    shown,
    followed,
    after,
  };
}

test("a release that went well is followed up once, and a follow-up that fails never blocks recording it", async () => {
  const w = world();
  const release = w.tapped();
  w.after.fails = true;
  w.marked(release, { step: "release", ok: true, kind: "build", deployed: true, version: "1.2.0" });
  await w.round();
  expect(w.store.get(release.id)?.state).toBe("released");
  expect(w.followed).toEqual([
    {
      id: release.id,
      repositoryId: w.app.id,
      sha: release.sha,
      version: "1.2.0",
      proposedAt: at(-10),
      tappedAt: at(0),
      kind: "build",
      ok: true,
    },
  ]);
  await w.round();
  expect(w.followed).toHaveLength(1);
});

test("a release whose phone step failed is not followed up as good", async () => {
  const w = world();
  const release = w.tapped();
  w.marked(release, { step: "release", ok: false, deployed: true, reason: "The phone step failed." });
  await w.round();
  expect(w.store.get(release.id)?.state).toBe("released");
  expect(w.followed.map((one) => one.ok)).toEqual([false]);
});

test("a setup marker that is ok marks setup done and says nothing", async () => {
  const w = world();
  w.store.markSetupStarting(w.app.id, sha(9), at(0));
  w.say(`streaks:${sha(9)}`, marker({ step: "setup", ok: true }));
  await w.round();
  expect(w.store.production(w.app.id).setupState).toBe("done");
  expect(w.posts).toEqual([]);
});

test("a failed setup says why, offers the retry again, and marks setup failed", async () => {
  const w = world();
  const proposal = w.tapped();
  w.store.untap(proposal.id);
  w.store.markSetupStarting(w.app.id, sha(9), at(0));
  w.slack.posted({ kind: "production", ref: `${proposal.id}:setup`, channel: "D1", ts: "1.1" });
  w.slack.closed("D1", "1.1");
  w.say(`streaks:${sha(9)}`, marker({ step: "setup", ok: false, reason: "The Cloudflare token was refused." }));
  await w.round();
  expect(w.store.production(w.app.id).setupState).toBe("failed");
  expect(w.shown()).toContain("The Cloudflare token was refused.");
  expect(w.shown()).toContain("Tap Set up production again to retry.");
  // The settled proposal is posted again, with its button.
  expect(w.slack.unposted().map((one) => one.ref)).toEqual([`${proposal.id}:setup`]);
});

test("a release that is ok is released, tagged at its commit, and announced with what phones get", async () => {
  const w = world();
  const release = w.tapped();
  w.marked(release, { step: "release", ok: true, kind: "update", deployed: true, version: "1.2.0" });
  await w.round();
  expect(w.store.get(release.id)).toMatchObject({ state: "released", kind: "update" });
  expect(w.tags).toEqual([
    { owner: "acme", name: "streaks", tag: "v1.2.0", target: sha(1), notes: "### Features\n* add streaks\n" },
  ]);
  expect(w.shown()).toContain("v1.2.0 is live.");
  expect(w.shown()).toContain("Phones get it as an update within minutes.");
});

test("a build says it was uploaded; kind none shows the marker's reason", async () => {
  const w = world();
  const build = w.tapped(1);
  w.marked(build, { step: "release", ok: true, kind: "build", deployed: true });
  // One production step at a time per app, so the second release is another app's.
  const notes = w.make("notes");
  const none = w.tapped(2, notes, "1.2.1");
  w.marked(none, { step: "release", ok: true, kind: "none", deployed: true, reason: "No phone change." }, notes);
  await w.round();
  expect(w.shown()).toContain("Uploaded to App Store Connect.");
  expect(w.shown()).toContain("No phone change.");
});

test("a phone failure after a live deploy is released with the warning, and tagged", async () => {
  const w = world();
  const release = w.tapped();
  w.marked(release, {
    step: "release",
    ok: false,
    deployed: true,
    reason: "The API and web app are live on v1.2.0, but the phone release failed.",
  });
  await w.round();
  expect(w.store.get(release.id)).toMatchObject({
    state: "released",
    reason: expect.stringContaining("phone release"),
  });
  expect(w.tags).toHaveLength(1);
  expect(w.shown()).toContain("v1.2.0 is live.");
  expect(w.shown()).toContain("but the phone release failed.");
});

test("a rollback is announced, and the restore is offered only when migrations ran", async () => {
  const w = world();
  const withBookmark = w.tapped(1);
  w.marked(withBookmark, {
    step: "release",
    ok: false,
    rolledBack: true,
    deployed: false,
    bookmark: "0000-abc",
    bookmarkAt: "2026-12-18T10:05:00.000Z",
    reason: "The live check failed.",
  });
  const notes = w.make("notes");
  const without = w.tapped(2, notes, "1.2.1");
  w.marked(without, { step: "release", ok: false, rolledBack: true, deployed: false }, notes);
  await w.round();
  expect(w.store.get(withBookmark.id)).toMatchObject({ state: "rolled_back", restoreState: "offered" });
  expect(w.store.get(without.id)).toMatchObject({ state: "rolled_back", restoreState: "none" });
  expect(w.shown()).toContain(
    "v1.2.0 failed its live check, so the previous version was put back. The database was not restored.",
  );
  expect(w.tags).toEqual([]);
  // The offer is its own message, and says what a restore would undo.
  const [offer] = w.slack.unposted();
  expect(offer?.ref).toBe(`${withBookmark.id}:restore`);
  const message = restoreOfferMessage(offer!);
  expect(JSON.stringify(message)).toContain("since 2026-12-18 10:05 UTC");
  expect(JSON.stringify(message)).toContain("restore_database");
});

test("a rollback that did not work says to check GitHub now, with the Actions link", async () => {
  const w = world();
  const release = w.tapped();
  w.marked(release, { step: "release", ok: false, rolledBack: false, deployed: true, reason: "Rollback refused." });
  await w.round();
  expect(w.store.get(release.id)?.state).toBe("failed");
  expect(w.shown()).toContain("Production could not be put back");
  expect(w.shown()).toContain("https://github.com/acme/streaks/actions");
  expect(w.store.get(release.id)?.restoreState).toBe("none");
});

test("a failure before deploying changes nothing in production, and offers a restore only after migrations", async () => {
  const w = world();
  const plain = w.tapped(1);
  w.marked(plain, { step: "release", ok: false, deployed: false, reason: "The commit is not on main." });
  const notes = w.make("notes");
  const migrated = w.tapped(2, notes, "1.2.1");
  w.marked(
    migrated,
    {
      step: "release",
      ok: false,
      deployed: false,
      bookmark: "0000-def",
      bookmarkAt: "2026-12-18T10:06:00.000Z",
      reason: "The deploy step failed.",
    },
    notes,
  );
  await w.round();
  expect(w.store.get(plain.id)).toMatchObject({ state: "failed", restoreState: "none" });
  expect(w.store.get(migrated.id)).toMatchObject({ state: "failed", restoreState: "offered" });
  expect(w.shown()).toContain("v1.2.0 did not go out. Nothing changed in production.");
  expect(w.shown()).toContain("The commit is not on main.");
  // After migrations ran, it must not claim that nothing changed.
  expect(w.shown()).toContain(
    "v1.2.1 did not go out. The database migrations ran (or partly ran); a restore is offered next.",
  );
  expect(w.shown()).not.toContain("v1.2.1 did not go out. Nothing changed");
});

test("a restore says the database is back, or why it is not", async () => {
  const w = world();
  const release = w.tapped();
  w.store.finish(release.id, { ok: false, rolledBack: true, bookmark: "0000-abc", bookmarkAt: at(5) }, at(6));
  w.store.startRestore(release.id, at(7));
  w.marked(release, { step: "restore", ok: true, bookmark: "0000-abc", bookmarkAt: "2026-12-18T10:05:00.000Z" });
  await w.round();
  expect(w.store.get(release.id)?.restoreState).toBe("restored");
  expect(w.shown()).toContain("The database is back to 2026-12-18 10:05 UTC.");

  const bad = w.tapped(2, w.app, "1.2.1");
  w.store.finish(bad.id, { ok: false, rolledBack: true, bookmark: "0000-xyz", bookmarkAt: at(5) }, at(6));
  w.store.startRestore(bad.id, at(7));
  w.marked(bad, { step: "restore", ok: false, reason: "The restore was refused." });
  await w.round();
  expect(w.store.get(bad.id)?.restoreState).toBe("failed");
  expect(w.shown()).toContain("The restore was refused.");
});

test("no result 75 minutes after the tap fails the release, and a late marker is ignored", async () => {
  const w = world();
  const release = w.tapped();
  w.state.now = t0 + 74 * minute;
  await w.round();
  expect(w.store.get(release.id)?.state).toBe("releasing");
  w.state.now = t0 + 75 * minute;
  await w.round();
  expect(w.store.get(release.id)?.state).toBe("failed");
  expect(w.shown()).toContain("No result from the release workflow; check it on GitHub.");
  expect(w.shown()).toContain("https://github.com/acme/streaks/actions");
  // A marker that turns up afterwards changes nothing: the release stays failed and nothing more is said.
  w.marked(release, { step: "release", ok: true, kind: "update", deployed: true });
  await w.round();
  expect(w.store.get(release.id)?.state).toBe("failed");
  expect(w.posts).toHaveLength(1);
  expect(w.tags).toEqual([]);
});

test("no result 75 minutes after the tap fails a setup", async () => {
  const w = world();
  w.store.markSetupStarting(w.app.id, sha(9), at(0));
  w.state.now = t0 + 75 * minute;
  await w.round();
  expect(w.store.production(w.app.id).setupState).toBe("failed");
  expect(w.shown()).toContain("No result from the setup workflow; check it on GitHub.");
});

test("no result 75 minutes after the tap fails a restore", async () => {
  const w = world();
  const release = w.tapped();
  w.store.finish(release.id, { ok: false, rolledBack: true, bookmark: "0000-abc", bookmarkAt: at(5) }, at(6));
  w.store.startRestore(release.id, at(10));
  w.state.now = t0 + 84 * minute;
  await w.round();
  expect(w.store.get(release.id)?.restoreState).toBe("restoring");
  w.state.now = t0 + 85 * minute;
  await w.round();
  expect(w.store.get(release.id)?.restoreState).toBe("failed");
  expect(w.shown()).toContain("No result from the restore-database workflow; check it on GitHub.");
});

test("a marker from anyone but the Actions bot is ignored", async () => {
  const w = world();
  const release = w.tapped();
  w.marked(release, { step: "release", ok: true, kind: "update", deployed: true }, w.app, { author: "mallory" });
  w.marked(release, { step: "release", ok: true, kind: "update", deployed: true }, w.app, { bot: false });
  await w.round();
  expect(w.store.get(release.id)?.state).toBe("releasing");
  expect(w.posts).toEqual([]);
});

test("nothing is announced twice", async () => {
  const w = world();
  const release = w.tapped();
  w.marked(release, { step: "release", ok: true, kind: "update", deployed: true });
  await w.round();
  await w.round();
  await w.round();
  expect(w.posts).toHaveLength(1);
  expect(w.tags).toHaveLength(1);
});

test("a message Slack refuses leaves the state alone and is sent on the next round", async () => {
  const w = world();
  const release = w.tapped();
  w.marked(release, { step: "release", ok: true, kind: "update", deployed: true });
  w.state.postFails = true;
  await w.round();
  expect(w.store.get(release.id)?.state).toBe("releasing");
  expect(w.tags).toEqual([]);
  w.state.postFails = false;
  await w.round();
  expect(w.store.get(release.id)?.state).toBe("released");
  expect(w.posts).toHaveLength(1);
});

test("a GitHub release that cannot be made is logged and does not undo released", async () => {
  const w = world();
  const release = w.tapped();
  w.marked(release, { step: "release", ok: true, kind: "update", deployed: true });
  w.state.tagFails = true;
  await w.round();
  expect(w.store.get(release.id)?.state).toBe("released");
  expect(w.posts).toHaveLength(1);
});

test("one repository that cannot be read does not stop the others", async () => {
  const w = world();
  const other = w.make("planner");
  const first = w.tapped(1, w.app);
  const second = w.tapped(2, other);
  w.marked(first, { step: "release", ok: true, kind: "update", deployed: true });
  w.marked(second, { step: "release", ok: true, kind: "update", deployed: true }, other);
  w.state.commentsFail.add("streaks");
  await w.round();
  expect(w.store.get(first.id)?.state).toBe("releasing");
  expect(w.store.get(second.id)?.state).toBe("released");
});

test("the restore offer message is its own phase: posted once, and settled when the restore starts", () => {
  const w = world();
  const release = w.tapped();
  w.store.finish(release.id, { ok: false, rolledBack: true, bookmark: "0000-abc", bookmarkAt: at(5) }, at(6));
  const [offer] = w.slack.unposted();
  expect(offer).toMatchObject({ kind: "production", ref: `${release.id}:restore` });
  w.slack.posted({ kind: "production", ref: `${release.id}:restore`, channel: "D1", ts: "2.2" });
  expect(w.slack.settled()).toEqual([]);
  w.store.startRestore(release.id, at(7));
  expect(w.slack.settled()).toMatchObject([{ ref: `${release.id}:restore`, outcome: "Restoring the database." }]);
});

test("a tap that GitHub did not start clears the settled message so it is posted again", () => {
  const w = world();
  w.store.markSetupStarting(w.app.id, sha(9), at(0));
  w.store.markSetup(w.app.id, true);
  const release = w.tapped();
  w.slack.posted({ kind: "production", ref: `${release.id}:release`, channel: "D1", ts: "1.1" });
  w.slack.closed("D1", "1.1");
  w.store.untap(release.id);
  expect(w.slack.unposted().map((one) => one.ref)).toContain(`${release.id}:release`);
});

test("a retried setup does not read the earlier try's failed marker, only a newer one", async () => {
  const w = world();
  w.store.markSetupStarting(w.app.id, sha(9), at(0));
  w.say(`streaks:${sha(9)}`, marker({ step: "setup", ok: false, reason: "Token refused." }));
  await w.round();
  expect(w.store.production(w.app.id).setupState).toBe("failed");
  expect(w.posts).toHaveLength(1);

  // Tapped again at the same commit: the old marker (comment 1) is the baseline.
  w.store.markSetupStarting(w.app.id, sha(9), at(1), 1);
  await w.round();
  await w.round();
  expect(w.store.production(w.app.id).setupState).toBe("starting");
  expect(w.posts).toHaveLength(1);

  w.say(`streaks:${sha(9)}`, marker({ step: "setup", ok: true }));
  await w.round();
  expect(w.store.production(w.app.id).setupState).toBe("done");
  expect(w.posts).toHaveLength(1);
});

test("a restore does not read a marker that was there before its tap, only a newer one", async () => {
  const w = world();
  const release = w.tapped();
  w.store.finish(release.id, { ok: false, rolledBack: true, bookmark: "0000-abc", bookmarkAt: at(5) }, at(6));
  w.marked(release, { step: "restore", ok: false, reason: "An earlier try failed." });
  w.store.startRestore(release.id, at(7), 1);
  await w.round();
  await w.round();
  expect(w.store.get(release.id)?.restoreState).toBe("restoring");
  expect(w.posts).toEqual([]);

  w.marked(release, { step: "restore", ok: true, bookmarkAt: "2026-12-18T10:05:00.000Z" });
  await w.round();
  expect(w.store.get(release.id)?.restoreState).toBe("restored");
  expect(w.shown()).toContain("The database is back to 2026-12-18 10:05 UTC.");
});

test("a rollback message says the previous version was put back once, not twice", async () => {
  const w = world();
  const release = w.tapped();
  w.marked(release, {
    step: "release",
    ok: false,
    rolledBack: true,
    deployed: false,
    reason: "A live check failed after the release. The previous version was put back.",
  });
  await w.round();
  const text = w.shown();
  expect(text.match(/put back/g)).toHaveLength(1);
  expect(text).toContain("A live check failed after the release.");
});

test("a restore is not offered when the rollback failed and the new code may be live", async () => {
  const w = world();
  const release = w.tapped();
  w.marked(release, {
    step: "release",
    ok: false,
    rolledBack: false,
    deployed: true,
    bookmark: "0000-abc",
    bookmarkAt: "2026-12-18T10:05:00.000Z",
    reason: "A live check failed after the release. The previous version could not be put back.",
  });
  await w.round();
  expect(w.store.get(release.id)).toMatchObject({ state: "failed", restoreState: "none" });
  expect(w.slack.unposted()).toEqual([]);
  expect(w.shown()).not.toContain("The previous version could not be put back.");
});

test("a restore offer is withdrawn, and its message settled, when a newer release is tapped", async () => {
  const w = world();
  const old = w.tapped(1);
  w.marked(old, {
    step: "release",
    ok: false,
    rolledBack: true,
    deployed: false,
    bookmark: "0000-abc",
    bookmarkAt: "2026-12-18T10:05:00.000Z",
  });
  await w.round();
  expect(w.store.get(old.id)?.restoreState).toBe("offered");
  w.slack.posted({ kind: "production", ref: `${old.id}:restore`, channel: "D1", ts: "3.3" });
  expect(w.slack.settled()).toEqual([]);

  w.tapped(2, w.app, "1.2.1");
  expect(w.store.get(old.id)?.restoreState).toBe("none");
  expect(w.slack.settled()).toMatchObject([{ ref: `${old.id}:restore`, outcome: "This no longer waits for you." }]);
});

test("addresses and the database id from a marker are stored, and a later marker without them leaves them alone", async () => {
  const w = world();
  const release = w.tapped(1);
  w.marked(release, {
    step: "release",
    ok: false,
    reason: "health failed",
    apiUrl: "https://api.example.com",
    webUrl: "https://web.example.com",
    databaseId: "0123abcd-0123-4abc-8def-0123456789ab",
  });
  await w.round();
  expect(w.store.production(w.app.id)).toMatchObject({
    apiUrl: "https://api.example.com",
    webUrl: "https://web.example.com",
    databaseId: "0123abcd-0123-4abc-8def-0123456789ab",
  });

  const next = w.tapped(2);
  w.marked(next, { step: "release", ok: true, apiUrl: "https://api2.example.com" });
  await w.round();
  expect(w.store.production(w.app.id)).toMatchObject({
    apiUrl: "https://api2.example.com",
    webUrl: "https://web.example.com",
    databaseId: "0123abcd-0123-4abc-8def-0123456789ab",
  });
});
