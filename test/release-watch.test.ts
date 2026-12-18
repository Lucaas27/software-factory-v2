import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";
import { githubCommits } from "../src/releases/commits.ts";
import { lastReleaseMarker, parseReleaseMarker } from "../src/releases/marker.ts";
import { type ReleaseCommit, type RepoComment, watchReleases } from "../src/server/release-watch.ts";
import { releaseMessage } from "../src/slack/messages.ts";

const script = join(process.cwd(), "templates", "app", "scripts", "release-marker.mjs");
const BOT = "github-actions[bot]";
const minute = 60_000;
const start = Date.parse("2026-12-18T10:00:00Z");

/** The marker line exactly as the template's own script prints it. */
const templateMarker = (result: object) =>
  execFileSync("node", [script, JSON.stringify(result)], { encoding: "utf8" }).trim();
const marker = (result: object) => ({ author: BOT, body: templateMarker(result) });

type Repo = { id: string; owner: string; name: string; defaultBranch: string; releasedSha: string | null };

function setup(options: { repositories?: Repo[] } = {}) {
  const repositories: Repo[] = options.repositories ?? [
    { id: "r1", owner: "acme", name: "streaks", defaultBranch: "main", releasedSha: "base" },
  ];
  const state = {
    now: start,
    commits: new Map<string, ReleaseCommit[]>(),
    comments: new Map<string, RepoComment[]>(),
    announced: [] as { repository: string; sha: string; release: Record<string, unknown> }[],
    failAnnounce: new Set<string>(),
    unreadable: new Set<string>(),
    asked: [] as { name: string; since: string | null }[],
  };
  const deps = {
    store: {
      appRepositories: () => repositories.map((repository) => ({ ...repository })),
      markReleased: (id: string, sha: string) => {
        const repository = repositories.find((one) => one.id === id)!;
        repository.releasedSha = sha;
      },
      markApp: () => {},
    },
    github: {
      commitsSince: async (_owner: string, name: string, _branch: string, since: string | null) => {
        state.asked.push({ name, since });
        if (state.unreadable.has(name)) throw new Error("boom");
        const all = state.commits.get(name) ?? [];
        if (since === null) return all.slice(-1);
        const at = all.findIndex((commit) => commit.sha === since);
        return all.slice(at + 1);
      },
      comments: async (_owner: string, name: string, sha: string) => state.comments.get(`${name}:${sha}`) ?? [],
    },
    announce: async (repository: { name: string }, release: { sha: string } & Record<string, unknown>) => {
      if (state.failAnnounce.has(repository.name)) throw new Error("slack down");
      state.announced.push({ repository: repository.name, sha: release.sha, release });
    },
    now: () => state.now,
  };
  const commit = (name: string, sha: string, title: string, at = start) => {
    state.commits.set(name, [...(state.commits.get(name) ?? []), { sha, title, committedAt: at }]);
  };
  return { repositories, state, deps, commit };
}

test("each new commit is announced once, oldest first, and not again", async () => {
  const { state, deps, commit, repositories } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: add streaks");
  commit("streaks", "c2", "fix: count rest days");
  state.comments.set("streaks:c1", [marker({ kind: "update", ok: true, preview: "https://p.example/1" })]);
  state.comments.set("streaks:c2", [marker({ kind: "build", ok: true })]);

  await watchReleases(deps);

  expect(state.announced.map((one) => one.sha)).toEqual(["c1", "c2"]);
  expect(state.announced[0]?.release).toMatchObject({
    title: "feat: add streaks",
    kind: "update",
    ok: true,
    preview: "https://p.example/1",
  });
  expect(repositories[0]?.releasedSha).toBe("c2");

  await watchReleases(deps);
  expect(state.announced).toHaveLength(2);
});

test("a commit without a marker waits until it is 30 minutes old, and it holds back the ones after it", async () => {
  const { state, deps, commit, repositories } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: one", start);
  commit("streaks", "c2", "feat: two", start);
  state.comments.set("streaks:c2", [marker({ kind: "update", ok: true })]);

  state.now = start + 29 * minute;
  await watchReleases(deps);
  expect(state.announced).toEqual([]);
  expect(repositories[0]?.releasedSha).toBe("base");

  state.now = start + 31 * minute;
  await watchReleases(deps);
  expect(state.announced.map((one) => one.sha)).toEqual(["c1", "c2"]);
  expect(state.announced[0]?.release).toMatchObject({ noResult: true, ok: false });
});

test("a marker from anyone but the Actions bot is ignored, even a forged one", async () => {
  const { state, deps, commit } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: one");
  state.comments.set("streaks:c1", [
    { author: "someone", body: templateMarker({ kind: "update", ok: true }) },
    { author: BOT, body: "no marker in here" },
  ]);

  state.now = start + minute;
  await watchReleases(deps);
  expect(state.announced).toEqual([]);

  state.now = start + 31 * minute;
  await watchReleases(deps);
  expect(state.announced[0]?.release).toMatchObject({ noResult: true });
});

test("the newest bot marker wins when a commit has several comments", async () => {
  const { state, deps, commit } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: one");
  state.comments.set("streaks:c1", [
    { id: 1, ...marker({ kind: "update", ok: false, reason: "old" }) },
    { id: 2, ...marker({ kind: "build", ok: true }) },
  ] as RepoComment[]);

  await watchReleases(deps);
  expect(state.announced[0]?.release).toMatchObject({ kind: "build", ok: true });
});

test("a failed Slack post does not mark the commit, so it is tried again, and other repositories go on", async () => {
  const { state, deps, commit, repositories } = setup({
    repositories: [
      { id: "r1", owner: "acme", name: "streaks", defaultBranch: "main", releasedSha: "base" },
      { id: "r2", owner: "acme", name: "habits", defaultBranch: "main", releasedSha: "base" },
    ],
  });
  for (const name of ["streaks", "habits"]) {
    commit(name, "base", "start");
    commit(name, "c1", "feat: one");
    state.comments.set(`${name}:c1`, [marker({ kind: "update", ok: true })]);
  }
  state.failAnnounce.add("streaks");

  await watchReleases(deps);
  expect(state.announced.map((one) => one.repository)).toEqual(["habits"]);
  expect(repositories.map((one) => one.releasedSha)).toEqual(["base", "c1"]);

  state.failAnnounce.clear();
  await watchReleases(deps);
  expect(state.announced.map((one) => one.repository)).toEqual(["habits", "streaks"]);
});

test("one unreadable repository does not stop the others", async () => {
  const { state, deps, commit } = setup({
    repositories: [
      { id: "r1", owner: "acme", name: "streaks", defaultBranch: "main", releasedSha: "base" },
      { id: "r2", owner: "acme", name: "habits", defaultBranch: "main", releasedSha: "base" },
    ],
  });
  for (const name of ["streaks", "habits"]) {
    commit(name, "base", "start");
    commit(name, "c1", "feat: one");
    state.comments.set(`${name}:c1`, [marker({ kind: "none", ok: true })]);
  }
  state.unreadable.add("streaks");

  await watchReleases(deps);
  expect(state.announced.map((one) => one.repository)).toEqual(["habits"]);
});

test("the first time, history is not announced: the watcher starts from the current head", async () => {
  const { state, deps, commit, repositories } = setup({
    repositories: [{ id: "r1", owner: "acme", name: "streaks", defaultBranch: "main", releasedSha: null }],
  });
  commit("streaks", "a", "one");
  commit("streaks", "b", "two");
  commit("streaks", "c", "three");

  await watchReleases(deps);
  expect(state.announced).toEqual([]);
  expect(repositories[0]?.releasedSha).toBe("c");

  commit("streaks", "d", "four");
  state.comments.set("streaks:d", [marker({ kind: "update", ok: true })]);
  await watchReleases(deps);
  expect(state.announced.map((one) => one.sha)).toEqual(["d"]);
});

test("a repository with no commits yet stays unset", async () => {
  const { state, deps, repositories } = setup({
    repositories: [{ id: "r1", owner: "acme", name: "streaks", defaultBranch: "main", releasedSha: null }],
  });

  await watchReleases(deps);
  expect(state.announced).toEqual([]);
  expect(repositories[0]?.releasedSha).toBeNull();
});

// The factory keeps its own copy of the marker parser. These feed it what the template's script really prints.
test("the factory's parser reads what the template's script writes", () => {
  const results = [
    { kind: "update", ok: true, preview: "https://staging.example.dev/x?a=1&b=2" },
    { kind: "build", ok: true, fingerprint: "abc123" },
    { kind: "none", ok: true },
    { kind: "update", ok: false, reason: "tests <failed> -->   and   & more" },
    { kind: "build", ok: false, reason: "x".repeat(500) },
  ];

  for (const result of results) {
    const parsed = parseReleaseMarker(`hello\n${templateMarker(result)}\nbye`);
    expect(parsed).toEqual({
      ...result,
      ...("reason" in result ? { reason: String(result.reason).slice(0, 300) } : {}),
    });
  }
});

test("the factory's parser agrees with the template's on odd comments", () => {
  const good = templateMarker({ kind: "update", ok: true });
  const later = templateMarker({ kind: "build", ok: false, reason: "later" });
  const texts = [
    "",
    "<!-- factory-release {not json} -->",
    `${good}\n${later}`,
    `${later}\nquoted: ${good.replace("<!--", "<!-- ")}`,
    '<!-- factory-release {"kind":"update","ok":true,"preview":"http://insecure.example"} -->',
    '<!-- factory-release {"kind":"update","ok":true,"preview":"javascript:alert(1)"} -->',
    '<!-- factory-release {"kind":"deploy","ok":true} -->',
    '<!-- factory-release {"kind":"update","ok":"yes"} -->',
    '<!-- factory-release {"kind":"update","ok":true,"reason":5} -->',
    '<!-- factory-release {"kind":"update","ok":true,"extra":1} -->',
    `${good}\n<!-- factory-release {broken -->`,
    `<!-- factory-release {"kind":"update","ok":true,"reason":"a b"} -->`,
  ];
  // The texts travel inside the program on stdin, because the script's own check reads the first argument.
  const program = `import { parseReleaseMarker } from ${JSON.stringify(`file://${script}`)};
console.log(JSON.stringify(${JSON.stringify(texts)}.map((text) => parseReleaseMarker(text))));`;
  const theirs = JSON.parse(execFileSync("node", ["--input-type=module"], { input: program, encoding: "utf8" }));

  expect(texts.map((text) => parseReleaseMarker(text))).toEqual(theirs);
});

test("lastReleaseMarker trusts only the Actions bot", () => {
  const body = templateMarker({ kind: "update", ok: true });
  expect(lastReleaseMarker([{ author: "someone", body }])).toBeNull();
  expect(lastReleaseMarker([{ author: BOT, body }])).toEqual({ kind: "update", ok: true });
});

test("a commit title is shown as plain text, and only the preview link is markup", () => {
  const title = "<!channel> *bold* `code` & <https://evil.example|click> @here";
  const message = releaseMessage({ title, kind: "update", ok: true, preview: "https://p.example/a|b" });

  expect(message.text).not.toContain("channel");
  expect(message.text).not.toContain("<");
  expect(message.text).toContain("Update on your phone");

  const blocks = message.blocks as {
    type: string;
    text?: { type: string; text: string; verbatim?: boolean; emoji?: boolean };
  }[];
  const withTitle = blocks.find((block) => block.text?.text.includes(title));
  expect(withTitle?.text).toMatchObject({ type: "plain_text", emoji: false });

  const markup = blocks.filter((block) => block.text?.type === "mrkdwn");
  expect(markup).toHaveLength(1);
  expect(markup[0]?.text).toMatchObject({ verbatim: true, text: "<https://p.example/a%7Cb|Preview>" });
  expect(message).toMatchObject({ unfurl_links: false, unfurl_media: false });
});

test("a long title is cut", () => {
  const message = releaseMessage({ title: "t".repeat(1_000), kind: "update", ok: true });
  const text = JSON.stringify(message.blocks);

  expect(text).not.toContain("t".repeat(300));
});

test("the words for update, build, nothing to ship, failure and no result", () => {
  const words = (release: Parameters<typeof releaseMessage>[0]) => JSON.stringify(releaseMessage(release));

  expect(words({ title: "x", kind: "update", ok: true })).toContain("Update on your phone within minutes");
  expect(words({ title: "x", kind: "build", ok: true })).toContain(
    "A new TestFlight build is coming; Apple processing takes a while",
  );
  expect(words({ title: "x", kind: "none", ok: true })).toContain("Nothing changed on your phone");
  const failed = words({ title: "x", kind: "update", ok: false, reason: "tests failed" });
  expect(failed).toContain("Staging failed: tests failed. Your phone stays on the last good version.");
  expect(failed).not.toContain("Update on your phone");
  expect(words({ title: "x", kind: "none", ok: false, noResult: true })).toContain("No staging result");
});

test("the GitHub reader lists commits oldest first and comments with their author", async () => {
  const requests: string[] = [];
  const fetcher = (async (url: URL | string) => {
    const path = String(url);
    requests.push(path);
    if (path.includes("/compare/")) {
      return Response.json({
        commits: [
          { sha: "c1c1c1c1", commit: { message: "feat: one\n\nbody", committer: { date: "2026-12-18T10:00:00Z" } } },
          { sha: "c2c2c2c2", commit: { message: "fix: two", author: { date: "2026-12-18T10:05:00Z" } } },
        ],
      });
    }
    if (path.includes("/comments")) {
      return Response.json([
        { id: 7, body: "hi", user: { login: BOT } },
        { id: 8, body: "ghost", user: null },
      ]);
    }
    return Response.json([
      { sha: "deadbeef", commit: { message: "feat: head", committer: { date: "2026-12-18T09:00:00Z" } } },
    ]);
  }) as typeof fetch;
  const github = githubCommits({ token: "t", fetcher });

  expect(await github.commitsSince("acme", "streaks", "main", "abc1234")).toEqual([
    { sha: "c1c1c1c1", title: "feat: one", committedAt: Date.parse("2026-12-18T10:00:00Z") },
    { sha: "c2c2c2c2", title: "fix: two", committedAt: Date.parse("2026-12-18T10:05:00Z") },
  ]);
  expect(await github.commitsSince("acme", "streaks", "main", null)).toEqual([
    { sha: "deadbeef", title: "feat: head", committedAt: Date.parse("2026-12-18T09:00:00Z") },
  ]);
  expect(await github.comments("acme", "streaks", "c1c1c1c1")).toEqual([
    { id: 7, author: BOT, body: "hi" },
    { id: 8, author: "", body: "ghost" },
  ]);
  expect(requests[0]).toContain("/repos/acme/streaks/compare/abc1234...main");
  await expect(github.commitsSince("acme", "streaks", "main", "not a sha")).rejects.toThrow();
});
