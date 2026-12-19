import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createReleaseRound } from "../src/server/release-round.ts";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { ProductionWatchStore } from "../src/storage/production-watch.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SlackStore } from "../src/storage/slack.ts";
import { StoreSubmissionStore } from "../src/storage/store-submissions.ts";
import { TokenStore } from "../src/storage/tokens.ts";

const key = Buffer.alloc(32, 3);
const marker = '<!-- factory-release {"kind":"update","ok":true,"preview":"https://p.example/x"} -->';
const productionMarker =
  '<!-- factory-production {"step":"release","ok":true,"kind":"update","deployed":true,"version":"1.0.0"} -->';
const storeMarker = '<!-- factory-production {"step":"store","ok":true,"state":"approved","version":"1.0.0"} -->';
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

function open(
  options: { owner?: boolean; bot?: boolean; publish?: boolean; read?: boolean; now?: number; hang?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "factory-release-round-"));
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const apps = new AppReleaseStore(path);
  const tokens = new TokenStore(path, { secretKey: key });
  const slack = new SlackStore(path);
  cleanups.push(() => {
    for (const store of [repositories, apps, tokens, slack]) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const repository = repositories.ensure({ provider: "github", owner: "acme", name: "streaks", defaultBranch: "main" });
  apps.markApp(repository.id);
  if (options.owner !== false) slack.setOwner("U123");
  if (options.bot !== false) tokens.set("slack_bot", "xoxb-bot-token-1");
  if (options.publish !== false) tokens.set("github_publish", "gh-publish-token-1");

  if (options.read === true) tokens.set("cloudflare_read", "cf-read-token-1");

  const log = {
    cloudflare: [] as string[],
    uptime: 0,
    commits: [] as { sha: string; title: string; committedAt: number }[],
    posts: [] as { channel: string; text: string; blocks: unknown }[],
    slackOk: true,
    slackError: "ratelimited",
    tags: [] as string[],
  };
  const round = createReleaseRound(path, {
    secretKey: key,
    ...(options.now === undefined ? {} : { now: () => options.now as number }),
    github: () => ({
      commitsSince: async (_o, _n, _b, since) =>
        since === null ? log.commits.slice(1) : log.commits.slice(log.commits.findIndex((c) => c.sha === since) + 1),
      root: async () => null,
      compare: async () => ({ commits: [], files: [], more: false, moreFiles: false }),
      file: async () => "",
      comments: async (_o, _n, sha) => [
        {
          id: 1,
          author: "github-actions[bot]",
          bot: true,
          body: sha === "f".repeat(40) ? productionMarker : sha === "e".repeat(40) ? storeMarker : marker,
        },
      ],
    }),
    releases: () =>
      ({
        create: async (_o: string, _n: string, input: { tag: string }) => void log.tags.push(input.tag),
      }) as never,
    uptimeFetcher: (async () => {
      log.uptime += 1;

      return new Response("", { status: 503 });
    }) as typeof fetch,
    cloudflareFetcher: (async (url: string | URL | Request) => {
      log.cloudflare.push(String(url));

      // A Cloudflare that never answers.
      if (options.hang) {
        return new Promise<Response>(() => undefined);
      }

      return String(url).endsWith("/accounts")
        ? Response.json({ success: true, result: [{ id: "acc" }] })
        : Response.json({
            success: true,
            result: {
              calculations: [
                {
                  aggregates: [
                    {
                      count: 2,
                      groups: [
                        { key: "$metadata.service", value: "streaks-api-production" },
                        { key: "$metadata.message", value: "boom 7" },
                      ],
                    },
                  ],
                },
              ],
            },
          });
    }) as typeof fetch,
    fetcher: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { channel: string; text: string; blocks: unknown };
      if (!log.slackOk) return Response.json({ ok: false, error: log.slackError });
      log.posts.push(body);
      return Response.json({ ok: true, channel: "D1", ts: "1.1" });
    },
  });
  cleanups.push(() => round.close());

  return { apps, repository, round, log, path, slack };
}

const commit = (sha: string, title: string) => ({ sha, title, committedAt: Date.now() });

test("what came after the root commit is posted to the owner once", async () => {
  const { round, log, apps, repository } = open();
  log.commits.push(commit("aaaaaaa1", "Initial commit"));

  await round.run();
  expect(log.posts).toEqual([]);
  expect(apps.appRepositories()[0]?.releasedSha).toBeNull();

  log.commits.push(commit("bbbbbbb2", "<!channel> *feat*"));
  await round.run();
  await round.run();

  expect(log.posts).toHaveLength(1);
  expect(log.posts[0]?.channel).toBe("U123");
  expect(JSON.stringify(log.posts[0])).toContain("Update on your phone within minutes");
  expect(apps.appRepositories()[0]).toMatchObject({
    id: repository.id,
    releasedSha: "bbbbbbb2",
    lastOkSha: "bbbbbbb2",
  });
});

test("a refused post leaves the commit unmarked, and the next round sends it", async () => {
  const { round, log, apps } = open();
  log.commits.push(commit("aaaaaaa1", "Initial commit"));
  log.commits.push(commit("bbbbbbb2", "feat: second"));
  log.slackOk = false;

  await round.run();
  expect(apps.appRepositories()[0]?.releasedSha).toBeNull();

  log.slackOk = true;
  await round.run();
  expect(log.posts).toHaveLength(1);
  expect(apps.appRepositories()[0]?.releasedSha).toBe("bbbbbbb2");
});

test("without a Slack owner, a bot token or a GitHub token nothing is read or marked", async () => {
  for (const missing of [{ owner: false }, { bot: false }, { publish: false }]) {
    const { round, log, apps } = open(missing);
    log.commits.push(commit("aaaaaaa1", "feat: first"));

    await round.run();

    expect([missing, apps.appRepositories()[0]?.releasedSha]).toEqual([missing, null]);
  }
});

test("the round tells the owner how a tapped production release went", async () => {
  const { round, log, repository, path } = open();
  const production = new AppProductionStore(path);
  cleanups.push(() => production.close());
  const proposal = production.propose({
    repositoryId: repository.id,
    goalId: "g1",
    sha: "f".repeat(40),
    version: "1.0.0",
    notes: "### Features\n* add streaks\n",
    databaseChange: "No database change.",
    at: new Date().toISOString(),
  })!;
  production.tap(proposal.id, new Date().toISOString());

  await round.run();
  await round.run();

  expect(production.get(proposal.id)?.state).toBe("released");
  expect(log.tags).toEqual(["v1.0.0"]);
  expect(log.posts.filter((post) => JSON.stringify(post).includes("v1.0.0 is live."))).toHaveLength(1);
});

test("production down is told without a GitHub token, and not without the owner or the bot token", async () => {
  for (const [options, told] of [
    [{ publish: false }, 1],
    [{}, 1],
    [{ owner: false }, 0],
    [{ bot: false }, 0],
  ] as const) {
    const { round, log, path, repository } = open(options);
    const production = new AppProductionStore(path);
    cleanups.push(() => production.close());
    production.setAddresses(repository.id, { apiUrl: "https://api.streaks.example" }, "2026-12-18T09:00:00.000Z");
    production.markSetupStarting(repository.id, "a".repeat(40), "2026-12-18T09:00:00.000Z");
    production.markSetup(repository.id, true);

    await round.run();
    await round.run();
    await round.run();

    expect([options, log.posts.filter((post) => post.text === "Production is down.").length]).toEqual([options, told]);
  }
});

test("a message Slack will never take leaves the uptime state unrecorded", async () => {
  const { round, log, path, repository } = open();
  const production = new AppProductionStore(path);
  cleanups.push(() => production.close());
  production.setAddresses(repository.id, { apiUrl: "https://api.streaks.example" }, "2026-12-18T09:00:00.000Z");
  production.markSetupStarting(repository.id, "a".repeat(40), "2026-12-18T09:00:00.000Z");
  production.markSetup(repository.id, true);
  log.slackOk = false;
  log.slackError = "msg_too_long";

  await round.run();
  await round.run();
  const watch = new ProductionWatchStore(path);
  cleanups.push(() => watch.close());

  expect(watch.uptime(repository.id, "api")).toMatchObject({ failures: 2, announcedDown: false });
});

function setUp(path: string, repositoryId: string) {
  const production = new AppProductionStore(path);
  cleanups.push(() => production.close());
  production.setAddresses(repositoryId, { apiUrl: "https://api.streaks.example" }, "2026-12-18T09:00:00.000Z");
  production.markSetupStarting(repositoryId, "a".repeat(40), "2026-12-18T09:00:00.000Z");
  production.markSetup(repositoryId, true);
}

test("new production errors are told without the GitHub publish token, and only once", async () => {
  const { round, log, path, repository } = open({ read: true, publish: false });
  setUp(path, repository.id);

  await round.run();
  await round.idle();

  expect(log.cloudflare.length).toBeGreaterThan(0);
  expect(log.posts.filter((post) => post.text === "New errors in production.")).toHaveLength(1);
  expect(JSON.stringify(log.posts.find((post) => post.text === "New errors in production.")?.blocks)).toContain(
    "boom 7 — 2 times (API)",
  );

  await round.run();
  await round.idle();

  expect(log.posts.filter((post) => post.text === "New errors in production.")).toHaveLength(1);
});

test("without the Cloudflare read token the error check is skipped and asks nothing", async () => {
  const { round, log, path, repository } = open({ publish: false });
  setUp(path, repository.id);

  await round.run();

  expect(log.cloudflare).toEqual([]);
  expect(log.posts.filter((post) => post.text === "New errors in production.")).toHaveLength(0);
});

test("the daily usage check runs in the round without GitHub, and tells Slack once a day", async () => {
  const w = open({ publish: false, read: true, now: Date.parse("2026-12-18T02:00:00.000Z") });
  const production = new AppProductionStore(w.path);
  cleanups.push(() => production.close());
  production.setAddresses(w.repository.id, { apiUrl: "https://api.streaks.example" }, "2026-12-18T00:00:00.000Z");
  production.markSetupStarting(w.repository.id, "a".repeat(40), "2026-12-01T00:00:00.000Z");
  production.markSetup(w.repository.id, true);

  await w.round.run();
  await w.round.idle();
  await w.round.run();
  await w.round.idle();

  // Cloudflare's stub does not answer the analytics question, so what could not be read is told, once.
  const usage = w.log.posts.filter((post) => post.text === "Usage could not be fully read.");

  expect(usage).toHaveLength(1);
  expect(JSON.stringify(usage[0]?.blocks)).toContain("Could not read: Workers requests");
});

test("a usage or error check that never answers does not stop the next minute's uptime check", async () => {
  const w = open({ publish: false, read: true, hang: true, now: Date.parse("2026-12-18T02:00:00.000Z") });
  const production = new AppProductionStore(w.path);
  cleanups.push(() => production.close());
  production.setAddresses(w.repository.id, { apiUrl: "https://api.streaks.example" }, "2026-12-18T00:00:00.000Z");
  production.markSetupStarting(w.repository.id, "a".repeat(40), "2026-12-01T00:00:00.000Z");
  production.markSetup(w.repository.id, true);

  await w.round.run();

  const first = w.log.uptime;
  const asked = w.log.cloudflare.length;

  expect(first).toBeGreaterThan(0);
  // Errors and usage are both waiting on Cloudflare; each asked its first question.
  expect(asked).toBeGreaterThan(0);

  await w.round.run();

  expect(w.log.uptime).toBeGreaterThan(first);
  // The steps still running were skipped, not started again.
  expect(w.log.cloudflare).toHaveLength(asked);
});

test("the round follows a submission in Apple's review and records the message for replies", async () => {
  const { round, log, repository, path, slack } = open();
  const submissions = new StoreSubmissionStore(path);
  cleanups.push(() => submissions.close());
  const sent = submissions.startAuto(
    repository.id,
    "rel-1",
    "e".repeat(40),
    new Date().toISOString(),
    new Date().toISOString(),
  );

  await round.run();
  await round.idle();
  await round.run();
  await round.idle();

  expect(log.posts.filter((post) => post.text.includes("Apple approved v1.0.0"))).toHaveLength(1);
  expect(submissions.get(sent?.id ?? "")?.state).toBe("approved");
  expect(slack.at("D1", "1.1")).toMatchObject({ kind: "store", ref: `${sent?.id}:approved` });
});

test("without the GitHub publish token the round does not follow Apple's review", async () => {
  const { round, log, repository, path } = open({ publish: false });
  const submissions = new StoreSubmissionStore(path);
  cleanups.push(() => submissions.close());
  const sent = submissions.startAuto(
    repository.id,
    "rel-1",
    "e".repeat(40),
    new Date().toISOString(),
    new Date().toISOString(),
  );

  await round.run();
  await round.idle();

  expect(log.posts).toEqual([]);
  expect(submissions.get(sent?.id ?? "")?.state).toBe("submitting");
});
