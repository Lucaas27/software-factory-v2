import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { describeMigrations, proposeReleases } from "../src/releases/production-proposal.ts";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { openDatabase } from "../src/storage/database.ts";
import { ProductionWatchStore } from "../src/storage/production-watch.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";

const minute = 60_000;
const base = Date.parse("2026-12-18T08:00:00Z");
const iso = (min: number) => new Date(base + min * minute).toISOString();
const sha = (c: string) => c.repeat(40);
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

function world(options: { repos?: number; titles?: string[]; files?: { path: string; status: string }[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-proposal-"));
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const apps = new AppReleaseStore(path);
  const production = new AppProductionStore(path);
  const watch = new ProductionWatchStore(path);
  cleanups.push(() => {
    for (const one of [repositories, apps, production, watch]) one.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const repos = Array.from({ length: options.repos ?? 1 }, (_, index) => {
    const repository = repositories.ensure({
      provider: "github",
      owner: "acme",
      name: index === 0 ? "streaks" : `app${index + 1}`,
      defaultBranch: "main",
    });
    apps.markApp(repository.id);
    return repository;
  });
  const state = {
    clock: 0,
    done: [] as string[],
    unreadable: new Set<string>(),
    compares: [] as { from: string; to: string }[],
    more: false,
    moreFiles: false,
    texts: new Map<string, string>(),
    titles: options.titles ?? ["feat: add streaks"],
    files: options.files ?? [],
  };
  const deps = {
    repositories: apps,
    goals: { doneGoalIds: () => state.done },
    production,
    watch,
    github: {
      root: async () => sha("0"),
      compare: async (_o: string, name: string, from: string, to: string) => {
        if (state.unreadable.has(name)) throw new Error("boom");
        state.compares.push({ from, to });
        return {
          commits: state.titles.map((title, i) => ({ sha: `${i}`.repeat(40), title })),
          files: state.files,
          more: state.more,
          moreFiles: state.moreFiles,
        };
      },
      file: async (_o: string, _n: string, path: string) => state.texts.get(path) ?? "",
    },
    now: () => base + state.clock * minute,
  };
  const round = async (at?: number) => {
    if (at !== undefined) state.clock = at;
    await proposeReleases(deps);
  };
  const rows = () => {
    const db = openDatabase(path);
    const found = db
      .prepare(
        "SELECT id, repository_id, goal_id, sha, version, notes, database_change, state FROM app_production_releases ORDER BY rowid",
      )
      .all() as {
      id: string;
      repository_id: string;
      goal_id: string;
      sha: string;
      version: string;
      notes: string;
      database_change: string;
      state: string;
    }[];
    db.close();
    return found;
  };
  const ok = (commit: string, min: number, repository = repos[0]!) => apps.markOk(repository.id, commit, iso(min));
  // A baseline round with no done goals, then a goal done at minute 10 and its commit announced ok at minute 15.
  const ready = async (goals = ["g1"], commit = sha("a")) => {
    await round(0);
    state.done = goals;
    await round(10);
    for (const repository of repos) ok(commit, 15, repository);
  };

  return { repos, state, deps, round, rows, ok, ready, production, apps, watch };
}

test("a goal done after the first look, its commit ok on staging and quiet, is proposed once", async () => {
  const w = world();
  await w.ready();

  await w.round(74);
  expect(w.rows()).toEqual([]);
  await w.round(80);
  await w.round(90);

  expect(w.rows()).toMatchObject([
    { goal_id: "g1", sha: sha("a"), version: "1.0.0", database_change: "No database change.", state: "proposed" },
  ]);
  expect(w.state.compares[0]).toEqual({ from: sha("0"), to: sha("a") });
});

test("goals that were already done when the repository was first seen trigger nothing", async () => {
  const w = world();
  w.state.done = ["old1", "old2"];
  await w.round(0);
  w.ok(sha("a"), 5);
  await w.round(100);
  expect(w.rows()).toEqual([]);
});

test("a goal done before its merge reached staging waits for an ok commit announced after it", async () => {
  const w = world();
  await w.round(0);
  w.ok(sha("9"), 5);
  w.state.done = ["g1"];
  await w.round(10);
  await w.round(100);
  expect(w.rows()).toEqual([]);

  w.ok(sha("a"), 105);
  await w.round(170);
  expect(w.rows().map((row) => row.sha)).toEqual([sha("a")]);
});

test("a failure announced after the candidate means no proposal; one before it does not block", async () => {
  const blocked = world();
  await blocked.ready();
  blocked.apps.markFailed(blocked.repos[0]!.id, iso(20));
  await blocked.round(100);
  expect(blocked.rows()).toEqual([]);

  const free = world();
  await free.ready();
  free.apps.markFailed(free.repos[0]!.id, iso(12));
  await free.round(100);
  expect(free.rows()).toHaveLength(1);
});

test("59 minutes is too soon and 61 is quiet", async () => {
  const w = world();
  await w.ready();
  await w.round(15 + 59);
  expect(w.rows()).toEqual([]);
  await w.round(15 + 61);
  expect(w.rows()).toHaveLength(1);
});

test("no done goal, or no ok commit at all, means no proposal", async () => {
  const none = world();
  await none.round(0);
  none.ok(sha("a"), 5);
  await none.round(100);
  expect(none.rows()).toEqual([]);

  const bare = world();
  await bare.round(0);
  bare.state.done = ["g1"];
  await bare.round(10);
  await bare.round(100);
  expect(bare.rows()).toEqual([]);
});

test("the commit already in production is not proposed", async () => {
  const w = world();
  await w.ready();
  const first = w.production.propose({
    repositoryId: w.repos[0]!.id,
    goalId: "x",
    sha: sha("b"),
    version: "1.2.3",
    notes: "n",
    databaseChange: "d",
    at: iso(1),
  });
  w.production.tap(first!.id, iso(2));
  w.production.finish(first!.id, { ok: true }, iso(3));
  w.ok(sha("b"), 15);
  await w.round(100);
  expect(w.rows().map((row) => row.sha)).toEqual([sha("b")]);
});

test("the compare starts at the last release and the version follows it", async () => {
  const w = world({ titles: ["feat: more", "chore: tidy"] });
  const old = w.production.propose({
    repositoryId: w.repos[0]!.id,
    goalId: "x",
    sha: sha("b"),
    version: "1.2.3",
    notes: "n",
    databaseChange: "d",
    at: iso(-50),
  });
  w.production.tap(old!.id, iso(-40));
  w.production.finish(old!.id, { ok: true }, iso(-30));
  await w.ready();
  await w.round(100);
  expect(w.state.compares[0]).toEqual({ from: sha("b"), to: sha("a") });
  expect(w.rows().at(-1)).toMatchObject({ version: "1.3.0" });
});

test("only chores and plain subjects make a patch", async () => {
  const w = world({ titles: ["chore: tidy", "not conventional at all"] });
  const old = w.production.propose({
    repositoryId: w.repos[0]!.id,
    goalId: "x",
    sha: sha("b"),
    version: "1.2.3",
    notes: "n",
    databaseChange: "d",
    at: iso(-50),
  });
  w.production.tap(old!.id, iso(-40));
  w.production.finish(old!.id, { ok: true }, iso(-30));
  await w.ready();
  await w.round(100);
  expect(w.rows().at(-1)).toMatchObject({ version: "1.2.4" });
});

test("a declined commit is not proposed again, and a new ok commit alone is not enough", async () => {
  const w = world();
  await w.ready();
  await w.round(100);
  w.production.decline(w.rows()[0]!.id);

  w.ok(sha("c"), 120);
  await w.round(200);
  expect(w.rows()).toHaveLength(1);

  // A goal done afterwards, with a commit announced after it, is proposed.
  w.state.done = ["g1", "g2"];
  await w.round(210);
  w.ok(sha("d"), 215);
  await w.round(300);
  expect(w.rows().map((row) => [row.goal_id, row.sha])).toEqual([
    ["g1", sha("a")],
    ["g2", sha("d")],
  ]);
});

test("a failed or rolled back commit is never proposed again", async () => {
  for (const result of [{ ok: false }, { ok: false, rolledBack: true }]) {
    const w = world();
    await w.ready();
    await w.round(100);
    const id = w.rows()[0]!.id;
    w.production.tap(id, iso(101));
    w.production.finish(id, result, iso(102));

    w.state.done = ["g1", "g2"];
    await w.round(110);
    w.ok(sha("a"), 120);
    await w.round(200);
    expect(w.rows()).toHaveLength(1);
  }
});

test("a parent and its phases done together make one proposal", async () => {
  const w = world();
  await w.ready(["parent", "phase1", "phase2"]);
  await w.round(100);
  await w.round(101);
  expect(w.rows()).toHaveLength(1);
});

test("an empty comparison proposes nothing", async () => {
  const w = world({ titles: [] });
  await w.ready();
  await w.round(100);
  expect(w.rows()).toEqual([]);
});

test("a hostile subject stays plain in the notes", async () => {
  const w = world({ titles: ["feat: [click](http://evil.example) <!channel> `x` *bold*"] });
  await w.ready();
  await w.round(100);
  const line = (w.rows()[0]?.notes ?? "").split("\n").find((one) => one.startsWith("* ")) ?? "";
  expect(line).toContain("click");
  expect(line.slice(2)).not.toMatch(/[<>[\]`*]/);
});

test("many commits, or more files than were listed, are said", async () => {
  const w = world();
  w.state.more = true;
  w.state.moreFiles = true;
  await w.ready();
  await w.round(100);
  expect(w.rows()[0]?.notes).toContain("and more");
  expect(w.rows()[0]?.database_change).toContain("More changes were not checked.");
});

test("added migrations are read at the candidate and described", async () => {
  const path = "apps/api/migrations/0002_habits.sql";
  const w = world({
    files: [
      { path, status: "added" },
      { path: "apps/api/src/index.ts", status: "modified" },
    ],
  });
  w.state.texts.set(path, "CREATE TABLE habits (id TEXT);");
  await w.ready();
  await w.round(100);
  expect(w.rows()[0]?.database_change).toBe("Adds the table habits. Deletes nothing.");
});

test("one unreadable repository does not stop another", async () => {
  const w = world({ repos: 2 });
  w.state.unreadable.add("streaks");
  await w.ready();
  await w.round(100);
  expect(w.rows().map((row) => row.repository_id)).toEqual([w.repos[1]!.id]);
});

test("describeMigrations", () => {
  expect(describeMigrations([])).toBe("No database change.");
  expect(
    describeMigrations([
      {
        path: "apps/api/migrations/0002.sql",
        text: 'CREATE TABLE IF NOT EXISTS "habits" (id TEXT);\nALTER TABLE entries ADD COLUMN streak INTEGER;',
      },
    ]),
  ).toBe("Adds the table habits and the column streak on entries. Deletes nothing.");
  expect(
    describeMigrations([
      { path: "a/0003.sql", text: "CREATE UNIQUE INDEX entries_day ON entries (day); INSERT INTO t VALUES ('a;b');" },
    ]),
  ).toBe("Adds the index entries_day and rows. Deletes nothing.");
  expect(describeMigrations([{ path: "apps/api/migrations/0004.sql", text: "-- nothing\n" }])).toBe(
    "No database change.",
  );
  expect(describeMigrations([{ path: "apps/api/migrations/0005.sql", text: "DROP TABLE habits;" }])).toBe(
    "Changes the database in a way a release must not: 0005.sql.",
  );
  expect(
    describeMigrations([
      { path: "apps/api/migrations/0006.sql", text: "INSERT INTO t VALUES (1) ON CONFLICT DO UPDATE SET a = 1;" },
    ]),
  ).toContain("must not");
  expect(describeMigrations([{ path: "m/0007.sql", text: "CREATE TABLE [we<ird]*name (id TEXT);" }])).toBe(
    "Adds the table weird. Deletes nothing.",
  );
});

test("nothing is proposed while a release of the repository is running", async () => {
  const w = world();
  await w.ready();
  await w.round(80);
  const [first] = w.rows();
  expect(first).toBeDefined();
  w.production.tap(first!.id, iso(80));

  // A newer goal finishes and staging is quiet again, but the release is still running.
  w.state.done = ["g1", "g2"];
  await w.round(90);
  w.ok(sha("b"), 95);
  await w.round(170);
  expect(w.rows()).toHaveLength(1);

  w.production.finish(first!.id, { ok: true, kind: "none", deployed: true }, iso(171));
  await w.round(172);
  expect(w.rows()).toHaveLength(2);
});

test("a staging error kind first seen 30 minutes ago keeps the proposal waiting; one seen 90 minutes ago does not", async () => {
  const w = world();
  await w.ready();
  // Staging is quiet from minute 80; a new staging kind at minute 50 is 30 minutes old then.
  w.watch.recordKinds(
    w.repos[0]!.id,
    "staging",
    [{ fingerprint: "s:boom", sample: "boom", count: 1 }],
    base + 50 * minute,
  );
  await w.round(80);

  expect(w.rows()).toEqual([]);

  // At minute 140 the same kind is 90 minutes old: staging has been quiet long enough again.
  await w.round(140);

  expect(w.rows()).toHaveLength(1);
});

test("a production error kind does not hold a proposal", async () => {
  const w = world();
  await w.ready();
  w.watch.recordKinds(
    w.repos[0]!.id,
    "production",
    [{ fingerprint: "s:boom", sample: "boom", count: 1 }],
    base + 60 * minute,
  );
  await w.round(80);
  await w.round(90);

  expect(w.rows()).toHaveLength(1);
});
