import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { githubCommits } from "../src/releases/commits.ts";
import { ReleasePublishError } from "../src/releases/github.ts";
import { lastReleaseMarker, parseReleaseMarker } from "../src/releases/marker.ts";
import { type ReleaseCommit, type RepoComment, watchReleases } from "../src/server/release-watch.ts";
import { SlackApiError } from "../src/slack/client.ts";
import { releaseMessage } from "../src/slack/messages.ts";

const script = join(process.cwd(), "templates", "app", "scripts", "release-marker.mjs");
const BOT = "github-actions[bot]";
const minute = 60_000;
const start = Date.parse("2026-12-18T10:00:00Z");

/** The marker line exactly as the template's own script prints it. */
const templateMarker = (result: object) =>
  execFileSync("node", [script, JSON.stringify(result)], { encoding: "utf8" }).trim();
const marker = (result: object) => ({ author: BOT, bot: true, body: templateMarker(result) });

type Repo = {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  releasedSha: string | null;
  lastOkSha?: string | null;
  lastOkAt?: string | null;
  lastFailedAt?: string | null;
};

function setup(options: { repositories?: Repo[] } = {}) {
  const repositories: Repo[] = options.repositories ?? [
    {
      id: "r1",
      owner: "acme",
      name: "streaks",
      defaultBranch: "main",
      releasedSha: "base",
      lastOkSha: null,
      lastOkAt: null,
      lastFailedAt: null,
    },
  ];
  const state = {
    now: start,
    commits: new Map<string, ReleaseCommit[]>(),
    comments: new Map<string, RepoComment[]>(),
    announced: [] as { repository: string; sha: string; release: Record<string, unknown> }[],
    failAnnounce: new Set<string>(),
    unreadable: new Set<string>(),
    asked: [] as { name: string; since: string | null }[],
    links: [] as { id: string; links: { web?: string; phone?: string } }[],
    configs: new Map<string, string>(),
    files: [] as string[],
  };
  const deps = {
    store: {
      appRepositories: () =>
        repositories.map((repository) => ({ lastOkSha: null, lastOkAt: null, lastFailedAt: null, ...repository })),
      markReleased: (id: string, sha: string) => {
        const repository = repositories.find((one) => one.id === id)!;
        repository.releasedSha = sha;
      },
      markApp: () => {},
      markOk: (id: string, sha: string, at: string) => {
        const repository = repositories.find((one) => one.id === id)!;
        repository.lastOkSha = sha;
        repository.lastOkAt = at;
      },
      markFailed: (id: string, at: string) => {
        repositories.find((one) => one.id === id)!.lastFailedAt = at;
      },
      setStagingLinks: (id: string, links: { web?: string; phone?: string }) => {
        state.links.push({ id, links });
      },
    },
    github: {
      commitsSince: async (_owner: string, name: string, _branch: string, since: string | null) => {
        state.asked.push({ name, since });
        if (state.unreadable.has(name)) throw new Error("boom");
        const all = state.commits.get(name) ?? [];
        if (since === null) return all.slice(1);
        const at = all.findIndex((commit) => commit.sha === since);
        return all.slice(at + 1);
      },
      comments: async (_owner: string, name: string, sha: string) => state.comments.get(`${name}:${sha}`) ?? [],
      file: async (_owner: string, name: string, path: string, sha: string) => {
        state.files.push(`${name}:${path}@${sha}`);
        const text = state.configs.get(name);
        if (text === undefined) throw new Error("not found");
        return text;
      },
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

test("a commit without a marker waits until it is 75 minutes old, and it holds back the ones after it", async () => {
  const { state, deps, commit, repositories } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: one", start);
  commit("streaks", "c2", "feat: two", start);
  state.comments.set("streaks:c2", [marker({ kind: "update", ok: true })]);

  state.now = start + 74 * minute;
  await watchReleases(deps);
  expect(state.announced).toEqual([]);
  expect(repositories[0]?.releasedSha).toBe("base");

  state.now = start + 76 * minute;
  await watchReleases(deps);
  expect(state.announced.map((one) => one.sha)).toEqual(["c1", "c2"]);
  expect(state.announced[0]?.release).toMatchObject({ noResult: true, ok: false });
});

test("a marker from anyone but the Actions bot is ignored, even a forged one", async () => {
  const { state, deps, commit } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: one");
  state.comments.set("streaks:c1", [
    { author: "someone", bot: false, body: templateMarker({ kind: "update", ok: true }) },
    { author: BOT, bot: true, body: "no marker in here" },
  ]);

  state.now = start + minute;
  await watchReleases(deps);
  expect(state.announced).toEqual([]);

  state.now = start + 76 * minute;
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
      {
        id: "r1",
        owner: "acme",
        name: "streaks",
        defaultBranch: "main",
        releasedSha: "base",
        lastOkSha: null,
        lastOkAt: null,
        lastFailedAt: null,
      },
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
      {
        id: "r1",
        owner: "acme",
        name: "streaks",
        defaultBranch: "main",
        releasedSha: "base",
        lastOkSha: null,
        lastOkAt: null,
        lastFailedAt: null,
      },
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

test("a repository's first look announces what came after its root commit, once", async () => {
  const { state, deps, commit, repositories } = setup({
    repositories: [{ id: "r1", owner: "acme", name: "streaks", defaultBranch: "main", releasedSha: null }],
  });
  commit("streaks", "root", "Initial commit");
  commit("streaks", "t1", "feat: start the app from the template");
  state.comments.set("streaks:t1", [marker({ kind: "build", ok: true })]);

  await watchReleases(deps);
  expect(state.announced.map((one) => one.sha)).toEqual(["t1"]);
  expect(repositories[0]?.releasedSha).toBe("t1");

  await watchReleases(deps);
  expect(state.announced).toHaveLength(1);
});

test("the first look with two commits after the root announces both, oldest first", async () => {
  const { state, deps, commit } = setup({
    repositories: [{ id: "r1", owner: "acme", name: "streaks", defaultBranch: "main", releasedSha: null }],
  });
  commit("streaks", "root", "Initial commit");
  commit("streaks", "t1", "feat: template");
  commit("streaks", "t2", "feat: first goal");
  state.comments.set("streaks:t1", [marker({ kind: "build", ok: true })]);
  state.comments.set("streaks:t2", [marker({ kind: "update", ok: true })]);

  await watchReleases(deps);
  expect(state.announced.map((one) => one.sha)).toEqual(["t1", "t2"]);
});

test("a repository holding only its root commit announces nothing and stays unset", async () => {
  const { state, deps, commit, repositories } = setup({
    repositories: [{ id: "r1", owner: "acme", name: "streaks", defaultBranch: "main", releasedSha: null }],
  });
  commit("streaks", "root", "Initial commit");

  await watchReleases(deps);
  expect(state.announced).toEqual([]);
  expect(repositories[0]?.releasedSha).toBeNull();
});

test("a round that fails for one repository logs its cause code and no secret", async () => {
  const { state, deps, repositories } = setup();
  const errors: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(args.join(" ")));
  state.unreadable.add("streaks");
  deps.github.commitsSince = async () => {
    throw new ReleasePublishError("GitHub answered 403 when listing commits.");
  };

  await watchReleases(deps);
  spy.mockRestore();
  expect(errors.join("\n")).toContain("GitHub answered 403");
  expect(repositories[0]?.releasedSha).toBe("base");

  const slack = vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(args.join(" ")));
  const { deps: other, commit, state: s2 } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat");
  s2.comments.set("streaks:c1", [marker({ kind: "none", ok: true })]);
  other.announce = async () => {
    throw new SlackApiError("ratelimited");
  };
  await watchReleases(other);
  slack.mockRestore();
  expect(errors.join("\n")).toContain("ratelimited");
});

test("a preview that is not https is left out of the message instead of failing it", () => {
  for (const preview of ["http://p.example/x", "javascript:alert(1)", "not a url"]) {
    const message = releaseMessage({ title: "x", kind: "update", ok: true, preview });

    expect(JSON.stringify(message)).not.toContain("Preview");
  }
});

// The factory keeps its own copy of the marker parser. These feed it what the template's script really prints.
test("the factory's parser reads what the template's script writes", () => {
  const results = [
    { kind: "update", ok: true, preview: "https://staging.example.dev/x?a=1&b=2" },
    { kind: "build", ok: true, fingerprint: "abc123" },
    { kind: "none", ok: true },
    { kind: "update", ok: false, reason: "tests <failed> -->   and   & more" },
    { kind: "build", ok: false, reason: "x".repeat(500) },
    { kind: "none", ok: false, reason: "Add the key", waiting: ["app_store_connect_key", "expo_project"] },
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
  expect(lastReleaseMarker([{ author: "someone", bot: false, body }])).toBeNull();
  // A person with the bot's login (a user type, not a Bot) is not believed either.
  expect(lastReleaseMarker([{ author: BOT, bot: false, body }])).toBeNull();
  expect(lastReleaseMarker([{ author: BOT, body }])).toBeNull();
  expect(lastReleaseMarker([{ author: BOT, bot: true, body }])).toEqual({ kind: "update", ok: true });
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
        { id: 7, body: "hi", user: { login: BOT, type: "Bot" } },
        { id: 9, body: "forged", user: { login: BOT, type: "User" } },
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
  expect(await github.comments("acme", "streaks", "c1c1c1c1")).toEqual([
    { id: 7, author: BOT, bot: true, body: "hi" },
    { id: 9, author: BOT, bot: false, body: "forged" },
    { id: 8, author: "", bot: false, body: "ghost" },
  ]);
  expect(requests[0]).toContain("/repos/acme/streaks/compare/abc1234...main");
  await expect(github.commitsSince("acme", "streaks", "main", "not a sha")).rejects.toThrow();
});

test("with no place kept, the reader walks from the root commit, and handles one commit, an empty repository and a lost base", async () => {
  const entry = (sha: string, message: string) => ({
    sha,
    commit: { message, committer: { date: "2026-12-18T09:00:00Z" } },
  });
  const run = async (mode: "many" | "single" | "empty" | "lost") => {
    const requests: string[] = [];
    const fetcher = (async (url: URL | string) => {
      const path = String(url);
      requests.push(path);
      if (mode === "empty") return new Response("{}", { status: 409 });
      if (path.includes("/compare/")) {
        return mode === "lost"
          ? new Response("{}", { status: 404 })
          : Response.json({ commits: [entry("a1a1a1a1", "feat: template"), entry("b2b2b2b2", "feat: goal")] });
      }
      if (path.includes("page=3")) return Response.json([entry("0000000a", "Initial commit")]);
      return Response.json([entry("b2b2b2b2", "feat: goal")], {
        headers:
          mode === "single"
            ? {}
            : {
                link: '<https://api.github.com/x?per_page=1&page=2>; rel="next", <https://api.github.com/x?per_page=1&page=3>; rel="last"',
              },
      });
    }) as typeof fetch;
    const found = await githubCommits({ token: "t", fetcher }).commitsSince("acme", "streaks", "main", null);

    return { found: found.map((commit) => commit.sha), requests };
  };

  const many = await run("many");
  expect(many.found).toEqual(["a1a1a1a1", "b2b2b2b2"]);
  expect(many.requests.at(-1)).toContain("/compare/0000000a...main?per_page=100");
  expect((await run("single")).found).toEqual([]);
  expect((await run("empty")).found).toEqual([]);
  // GitHub no longer knows the root (a rewritten branch): only the newest commit.
  expect((await run("lost")).found).toEqual(["b2b2b2b2"]);
});

test("an announced ok marker is the candidate from the announce time, a failed or missing one is a failure", async () => {
  const { state, deps, commit, repositories } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: add streaks", start - 5 * 60 * minute);
  commit("streaks", "c2", "fix: count rest days");
  state.comments.set("streaks:c1", [marker({ kind: "update", ok: true })]);
  state.comments.set("streaks:c2", [marker({ kind: "update", ok: false, reason: "Build failed" })]);
  state.now = start + 7 * minute;

  await watchReleases(deps);

  expect(repositories[0]).toMatchObject({
    lastOkSha: "c1",
    lastOkAt: new Date(start + 7 * minute).toISOString(),
    lastFailedAt: new Date(start + 7 * minute + 1).toISOString(),
  });
});

test("staging that waits only for the phone steps is neither a failure nor a candidate", async () => {
  const { state, deps, commit, repositories } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: add streaks");
  state.comments.set("streaks:c1", [
    marker({ kind: "none", ok: false, reason: "Add the key", waiting: ["app_store_connect_key"] }),
  ]);

  await watchReleases(deps);

  expect(state.announced[0]?.release).toMatchObject({ waiting: ["app_store_connect_key"] });
  expect(repositories[0]).toMatchObject({ lastOkSha: null, lastFailedAt: null });
});

test("the message for staging waiting on the phone lists the steps with the app's bundle IDs", () => {
  const text = JSON.stringify(
    releaseMessage({
      title: "feat: distances",
      kind: "none",
      ok: false,
      reason: "Add the key",
      waiting: ["app_store_connect_key", "expo_project"],
      repository: "Lucaas27/sidequest-v2",
      sha: "abc1234",
    }),
  );

  expect(text).toContain("Released to staging: the website and the API");
  expect(text).not.toContain("Staging failed");
  expect(text).toContain("app.lucaas27.sidequestv2");
  expect(text).toContain("app.lucaas27.sidequestv2.staging");
  expect(text).toContain("App Store Connect key");
  expect(text).toContain("eas-cli init");
  // The app's own bundle ID wins over the one worked out from its name.
  const own = JSON.stringify(
    releaseMessage({
      title: "x",
      kind: "none",
      ok: false,
      waiting: ["app_store_connect_key"],
      repository: "Lucaas27/sidequest-v2",
      bundleId: "co.uk.sidequest",
    }),
  );
  expect(own).toContain("co.uk.sidequest for production and co.uk.sidequest.staging for staging");
  expect(own).not.toContain("app.lucaas27");
  // Without the Expo step, it is not listed.
  const keyOnly = JSON.stringify(
    releaseMessage({ title: "x", kind: "none", ok: false, waiting: ["app_store_connect_key"], repository: "a/b" }),
  );
  expect(keyOnly).not.toContain("eas-cli init");
});

test("a commit with no staging result counts as a failure", async () => {
  const { state, deps, commit, repositories } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: add streaks", start - 80 * minute);

  await watchReleases(deps);

  expect(state.announced).toHaveLength(1);
  expect(repositories[0]).toMatchObject({ lastOkSha: null, lastFailedAt: new Date(start).toISOString() });
});

test("the GitHub reader finds the root, compares with the first hundred commits and reads a file", async () => {
  const requests: { path: string; accept: string }[] = [];
  const fetcher = (async (url: URL | string, init?: RequestInit) => {
    const path = String(url);
    requests.push({ path, accept: String((init?.headers as Record<string, string>).Accept) });
    if (path.includes("/compare/")) {
      return Response.json({
        total_commits: 130,
        commits: [
          { sha: "c1c1c1c1", commit: { message: "feat: one\n\nbody", committer: { date: "2026-12-18T10:00:00Z" } } },
        ],
        files: [{ filename: "apps/api/migrations/0002_a.sql", status: "added" }],
      });
    }
    if (path.includes("/contents/")) return new Response("CREATE TABLE a (id TEXT);");
    if (path.includes("page=3")) {
      return Response.json([
        { sha: "0a0a0a0a", commit: { message: "start", committer: { date: "2026-12-18T09:00:00Z" } } },
      ]);
    }
    return new Response("[]", { headers: { link: '<https://api.github.com/x?per_page=1&page=3>; rel="last"' } });
  }) as typeof fetch;
  const github = githubCommits({ token: "t", fetcher });

  expect(await github.root("acme", "streaks", "main")).toBe("0a0a0a0a");
  expect(await github.compare("acme", "streaks", "0a0a0a0a", "c1c1c1c1")).toEqual({
    commits: [{ sha: "c1c1c1c1", title: "feat: one" }],
    files: [{ path: "apps/api/migrations/0002_a.sql", status: "added" }],
    more: true,
    moreFiles: false,
  });
  expect(await github.file("acme", "streaks", "apps/api/migrations/0002_a.sql", "c1c1c1c1")).toBe(
    "CREATE TABLE a (id TEXT);",
  );
  expect(requests.at(-1)?.accept).toBe("application/vnd.github.raw+json");
  await expect(github.file("acme", "streaks", "../etc/passwd x", "c1c1c1c1")).rejects.toThrow();
});

test("in one batch the later commit's outcome wins, in either order", async () => {
  for (const [first, second, newestIsOk] of [
    [false, true, true],
    [true, false, false],
  ] as const) {
    const { state, deps, commit, repositories } = setup();
    commit("streaks", "base", "start");
    commit("streaks", "c1", "feat: one", start - 5 * 60 * minute);
    commit("streaks", "c2", "fix: two", start - 5 * 60 * minute);
    state.comments.set("streaks:c1", [marker({ kind: "update", ok: first })]);
    state.comments.set("streaks:c2", [marker({ kind: "update", ok: second })]);

    await watchReleases(deps);

    const ok = Date.parse(repositories[0]?.lastOkAt ?? "");
    const failed = Date.parse(repositories[0]?.lastFailedAt ?? "");
    expect(newestIsOk ? ok > failed : failed > ok).toBe(true);
  }
});

test("compare reads pages until all commits are in, up to ten pages", async () => {
  const pages: string[] = [];
  const fetcher = (async (url: URL | string) => {
    const path = String(url);
    pages.push(path);
    const page = Number(/page=(\d+)/.exec(path)?.[1] ?? 1);
    const commits = Array.from({ length: 100 }, (_, i) => ({
      sha: `${page}${String(i).padStart(2, "0")}`.padEnd(40, "a"),
      commit: { message: `fix: n${page}-${i}`, committer: { date: "2026-12-18T10:00:00Z" } },
    }));
    return Response.json({
      total_commits: 1500,
      commits,
      files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${page}-${i}`, status: "added" })),
    });
  }) as typeof fetch;
  const found = await githubCommits({ token: "t", fetcher }).compare("acme", "streaks", "a".repeat(40), "b".repeat(40));

  expect(pages).toHaveLength(10);
  expect(found.commits).toHaveLength(1000);
  expect(found.more).toBe(true);
  expect(found.moreFiles).toBe(true);
});

test("staging's website and phone app addresses are kept for the look message, from ok and waiting runs alike", async () => {
  const { state, deps, commit } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: a");
  commit("streaks", "c2", "feat: b");
  commit("streaks", "c3", "feat: c");
  state.comments.set("streaks:c1", [
    marker({
      kind: "none",
      ok: false,
      preview: "https://web.example",
      phonePreview: "https://phone.example",
      waiting: ["app_store_connect_key"],
    }),
  ]);
  state.comments.set("streaks:c2", [marker({ kind: "update", ok: true, preview: "https://web.example" })]);
  state.comments.set("streaks:c3", [marker({ kind: "none", ok: false, reason: "The checks failed." })]);

  await watchReleases(deps);

  expect(state.links).toEqual([
    { id: "r1", links: { web: "https://web.example", phone: "https://phone.example" } },
    { id: "r1", links: { web: "https://web.example" } },
  ]);
  expect(state.announced[0]?.release).not.toHaveProperty("phonePreview");
});

test("a run waiting for the phone steps names the bundle ID from the app's config at that commit", async () => {
  const { state, deps, commit } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: a");
  commit("streaks", "c2", "feat: b");
  const waiting = marker({ kind: "none", ok: false, waiting: ["app_store_connect_key"] });
  state.comments.set("streaks:c1", [waiting]);
  state.comments.set("streaks:c2", [marker({ kind: "update", ok: true })]);
  state.configs.set("streaks", 'const x = 1;\nconst bundleId = "co.uk.streaks";\n');

  await watchReleases(deps);

  expect(state.announced[0]?.release).toMatchObject({ bundleId: "co.uk.streaks" });
  // Only a waiting run needs it, so an ok one reads nothing.
  expect(state.files).toEqual(["streaks:apps/mobile/app.config.ts@c1"]);
  expect(state.announced[1]?.release).not.toHaveProperty("bundleId");
});

test("a config that cannot be read leaves the message to work the bundle ID out from the name", async () => {
  const { state, deps, commit } = setup();
  commit("streaks", "base", "start");
  commit("streaks", "c1", "feat: a");
  state.comments.set("streaks:c1", [marker({ kind: "none", ok: false, waiting: ["app_store_connect_key"] })]);

  await watchReleases(deps);

  expect(state.announced).toHaveLength(1);
  expect(state.announced[0]?.release).not.toHaveProperty("bundleId");
});

const stamp = "2026-12-22T09:47:41.1545144Z ";
const buildLog = [
  "\u001b[36;1mnpx eas-cli build\u001b[0m",
  "✖ Build failed",
  "",
  "🍏 iOS build failed:",
  '- Provisioning profile "x" doesn\'t include the Push Notifications capability.',
  "##[error]Process completed with exit code 1.",
  "Post job cleanup.",
]
  .map((line) => stamp + line)
  .join("\r\n");

function failureReader(answers: { log?: () => Response; runs?: object[] } = {}) {
  const calls: { url: string; headers: Headers }[] = [];
  const page = "https://github.com/acme/streaks/actions/runs/7/job/9";
  const fetcher = (async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: new Headers(init?.headers) });
    if (url.includes("/workflows/staging.yml/runs"))
      return Response.json({ workflow_runs: answers.runs ?? [{ id: 7 }] });
    if (url.includes("/runs/7/jobs")) {
      return Response.json({
        jobs: [
          {
            id: 9,
            conclusion: "failure",
            html_url: page,
            steps: [
              { name: "Check", conclusion: "success" },
              { name: "Update or build the phone app", conclusion: "failure" },
            ],
          },
          { id: 10, conclusion: "success", html_url: page, steps: [] },
        ],
      });
    }
    if (url.endsWith("/actions/jobs/9/logs")) {
      return new Response(null, { status: 302, headers: { location: "https://logs.example/9?sig=1" } });
    }
    return answers.log?.() ?? new Response(buildLog);
  }) as typeof fetch;
  return { calls, page, reader: githubCommits({ token: "secret-token", fetcher }) };
}

test("the GitHub reader says which staging step failed, with its last lines and a link", async () => {
  const { calls, page, reader } = failureReader();

  expect(await reader.stagingFailure("acme", "streaks", "abcdef1")).toEqual({
    step: "Update or build the phone app",
    url: page,
    lines: [
      "npx eas-cli build",
      "✖ Build failed",
      "🍏 iOS build failed:",
      '- Provisioning profile "x" doesn\'t include the Push Notifications capability.',
    ],
  });
  // The log sits on another host, which must never be given the token.
  const log = calls.find((call) => call.url.startsWith("https://logs.example/"));
  expect(log?.headers.has("authorization")).toBe(false);
});

test("an unreadable log still gives the step and the link, and no run gives nothing", async () => {
  const broken = failureReader({ log: () => new Response("gone", { status: 410 }) });
  expect(await broken.reader.stagingFailure("acme", "streaks", "abcdef1")).toEqual({
    step: "Update or build the phone app",
    url: broken.page,
    lines: [],
  });
  expect(await failureReader({ runs: [] }).reader.stagingFailure("acme", "streaks", "abcdef1")).toBeNull();
});

test("a failed release is announced with why; one that worked or waits is not looked up", async () => {
  const { state, deps, commit } = setup();
  const failure = { step: "Check", url: "https://github.com/x", lines: ["1 test failed"] };
  const asked: string[] = [];
  const github = {
    ...deps.github,
    stagingFailure: async (_owner: string, _name: string, sha: string) => {
      asked.push(sha);
      if (sha === "c4") throw new Error("boom");
      return failure;
    },
  };
  for (const sha of ["base", "c1", "c2", "c3", "c4"]) commit("streaks", sha, sha);
  state.comments.set("streaks:c1", [marker({ kind: "update", ok: true })]);
  state.comments.set("streaks:c2", [marker({ kind: "none", ok: false, waiting: ["expo_project"] })]);
  state.comments.set("streaks:c3", [marker({ kind: "none", ok: false, reason: "The checks failed." })]);
  state.comments.set("streaks:c4", [marker({ kind: "none", ok: false, reason: "The checks failed." })]);

  await watchReleases({ ...deps, github });

  expect(asked).toEqual(["c3", "c4"]);
  expect(state.announced.map((one) => one.release.failure)).toEqual([undefined, undefined, failure, undefined]);
});

test("a failure message shows the step, its last lines as plain text and a link to the log", () => {
  const message = releaseMessage({
    title: "x",
    kind: "build",
    ok: false,
    reason: "The phone release failed, so the phone stays on the last good version.",
    failure: {
      step: "Update or build",
      url: "https://github.com/a/b/actions/runs/7/job/9",
      lines: ["<!channel> no push"],
    },
  });
  const sections = message.blocks as { text: { type: string; text: string } }[];

  // The reason already says it, so it is not said twice.
  expect(sections[0]?.text.text).toBe(
    "Staging failed: The phone release failed, so the phone stays on the last good version.",
  );
  const why = sections.find((block) => block.text.text.includes("no push"));
  expect(why?.text).toMatchObject({ type: "plain_text" });
  expect(why?.text.text).toContain("Failed step: Update or build");
  expect(sections.at(-1)?.text.text).toContain("<https://github.com/a/b/actions/runs/7/job/9|Log>");
});
