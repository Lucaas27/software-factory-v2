import { expect, test } from "vitest";
import { describeMigrations, proposeReleases } from "../src/releases/production-proposal.ts";

const minute = 60_000;
const now = Date.parse("2026-12-18T12:00:00Z");
const iso = (ago: number) => new Date(now - ago * minute).toISOString();
const sha = (c: string) => c.repeat(40);

type Repo = {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  releasedSha: string | null;
  lastOkSha: string | null;
  lastOkAt: string | null;
  lastFailedAt: string | null;
};

function setup(
  options: {
    repos?: Partial<Repo>[];
    done?: string[];
    titles?: string[];
    files?: { path: string; status: string }[];
  } = {},
) {
  const repos: Repo[] = (options.repos ?? [{}]).map((one, index) => ({
    id: `r${index + 1}`,
    owner: "acme",
    name: index === 0 ? "streaks" : `app${index + 1}`,
    defaultBranch: "main",
    releasedSha: null,
    lastOkSha: sha("a"),
    lastOkAt: iso(61),
    lastFailedAt: null,
    ...one,
  }));
  const state = {
    proposals: [] as Record<string, unknown>[],
    released: new Map<string, { sha: string; version: string }>(),
    unreadable: new Set<string>(),
    compares: [] as { from: string; to: string }[],
    more: false,
    texts: new Map<string, string>(),
    open: new Set<string>(),
  };
  const deps = {
    repositories: { appRepositories: () => repos },
    goals: { doneGoalIds: () => options.done ?? ["g1"] },
    production: {
      lastReleased: (id: string) => state.released.get(id) ?? null,
      hasOpenProposal: (id: string, at: string) => state.open.has(`${id}:${at}`),
      propose: (input: { repositoryId: string; goalId: string }) => {
        if (state.proposals.some((p) => p.repositoryId === input.repositoryId && p.goalId === input.goalId))
          return null;
        state.proposals.push(input);
        return input;
      },
    },
    github: {
      root: async () => sha("0"),
      compare: async (_o: string, name: string, from: string, to: string) => {
        if (state.unreadable.has(name)) throw new Error("boom");
        state.compares.push({ from, to });
        const titles = options.titles ?? ["feat: add streaks"];
        return {
          commits: titles.map((title, i) => ({ sha: `${i}`.repeat(40), title })),
          files: options.files ?? [],
          more: state.more,
        };
      },
      file: async (_o: string, _n: string, path: string) => state.texts.get(path) ?? "",
    },
    now: () => now,
  };
  return { repos, state, deps };
}

test("a done goal with a quiet ok commit is proposed once and not again", async () => {
  const { state, deps } = setup();

  await proposeReleases(deps);
  await proposeReleases(deps);

  expect(state.proposals).toHaveLength(1);
  expect(state.proposals[0]).toMatchObject({
    repositoryId: "r1",
    goalId: "g1",
    sha: sha("a"),
    version: "1.0.0",
    databaseChange: "No database change.",
  });
  expect(state.compares[0]).toEqual({ from: sha("0"), to: sha("a") });
});

test("a failure announced after the candidate means no proposal", async () => {
  const { state, deps } = setup({ repos: [{ lastFailedAt: iso(10) }] });
  await proposeReleases(deps);
  expect(state.proposals).toHaveLength(0);
});

test("a failure before the candidate does not block", async () => {
  const { state, deps } = setup({ repos: [{ lastFailedAt: iso(100) }] });
  await proposeReleases(deps);
  expect(state.proposals).toHaveLength(1);
});

test("59 minutes is too soon and 61 is quiet", async () => {
  const early = setup({ repos: [{ lastOkAt: iso(59) }] });
  await proposeReleases(early.deps);
  expect(early.state.proposals).toHaveLength(0);

  const late = setup({ repos: [{ lastOkAt: iso(61) }] });
  await proposeReleases(late.deps);
  expect(late.state.proposals).toHaveLength(1);
});

test("a goal that is not done, or no ok commit at all, means no proposal", async () => {
  const none = setup({ done: [] });
  await proposeReleases(none.deps);
  expect(none.state.proposals).toHaveLength(0);

  const bare = setup({ repos: [{ lastOkSha: null, lastOkAt: null }] });
  await proposeReleases(bare.deps);
  expect(bare.state.proposals).toHaveLength(0);
});

test("the commit already in production is not proposed", async () => {
  const { state, deps } = setup();
  state.released.set("r1", { sha: sha("a"), version: "1.0.0" });
  await proposeReleases(deps);
  expect(state.proposals).toHaveLength(0);
});

test("the compare starts at the last release and the version follows it", async () => {
  const { state, deps } = setup({ titles: ["feat: more", "chore: tidy"] });
  state.released.set("r1", { sha: sha("b"), version: "1.2.3" });
  await proposeReleases(deps);
  expect(state.compares[0]).toEqual({ from: sha("b"), to: sha("a") });
  expect(state.proposals[0]).toMatchObject({ version: "1.3.0" });
});

test("only a chore is a patch, and a fix is a patch", async () => {
  const chore = setup({ titles: ["chore: tidy", "not conventional at all"] });
  chore.state.released.set("r1", { sha: sha("b"), version: "1.2.3" });
  await proposeReleases(chore.deps);
  expect(chore.state.proposals[0]).toMatchObject({ version: "1.2.4" });
});

test("a proposal for the same commit is not made for a second done goal", async () => {
  const { state, deps } = setup({ done: ["g1", "g2"] });
  await proposeReleases(deps);
  state.open.add(`r1:${sha("a")}`);
  await proposeReleases(deps);
  expect(state.proposals).toHaveLength(1);
});

test("an empty comparison proposes nothing", async () => {
  const { state, deps } = setup({ titles: [] });
  await proposeReleases(deps);
  expect(state.proposals).toHaveLength(0);
});

test("a hostile subject stays plain in the notes", async () => {
  const { state, deps } = setup({ titles: ["feat: [click](http://evil.example) <!channel> `x` *bold*"] });
  await proposeReleases(deps);
  const notes = String(state.proposals[0]?.notes);
  expect(notes).toContain("click");
  const line = notes.split("\n").find((one) => one.startsWith("* ")) ?? "";
  expect(line.slice(2)).not.toMatch(/[<>[\]`*]/);
});

test("many commits say and more", async () => {
  const { state, deps } = setup();
  state.more = true;
  await proposeReleases(deps);
  expect(String(state.proposals[0]?.notes)).toContain("and more");
});

test("added migrations are read at the candidate and described", async () => {
  const path = "apps/api/migrations/0002_habits.sql";
  const { state, deps } = setup({
    files: [
      { path, status: "added" },
      { path: "apps/api/src/index.ts", status: "modified" },
    ],
  });
  state.texts.set(path, "CREATE TABLE habits (id TEXT);");
  await proposeReleases(deps);
  expect(state.proposals[0]).toMatchObject({ databaseChange: "Adds the table habits. Deletes nothing." });
});

test("one unreadable repository does not stop another", async () => {
  const { state, deps } = setup({ repos: [{}, {}] });
  state.unreadable.add("streaks");
  await proposeReleases(deps);
  expect(state.proposals.map((p) => p.repositoryId)).toEqual(["r2"]);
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
