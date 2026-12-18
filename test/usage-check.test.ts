import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CloudflareReadError, type QuotaLine } from "../src/releases/cloudflare-read.ts";
import { checkUsage } from "../src/server/usage-check.ts";
import type { SlackText } from "../src/slack/messages.ts";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { ProductionWatchStore } from "../src/storage/production-watch.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";

const hour = 3_600_000;
const day = 24 * hour;
const t0 = Date.parse("2026-12-18T02:00:00.000Z");
let dir = "";
let path = "";
const closers: (() => void)[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-usage-"));
  path = join(dir, "factory.sqlite");
});
afterEach(() => {
  for (const close of closers.splice(0)) close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

type Datasets = {
  workers?: [string, number][];
  d1Rows?: [string, number, number][];
  d1Storage?: [string, number][];
  r2Storage?: [string, number][];
  r2Ops?: [string, string, number][];
};

function graphqlData(d: Datasets) {
  return {
    viewer: {
      accounts: [
        {
          workers: (d.workers ?? []).map(([scriptName, requests]) => ({
            sum: { requests },
            dimensions: { scriptName },
          })),
          d1Rows: (d.d1Rows ?? []).map(([databaseId, rowsRead, rowsWritten]) => ({
            sum: { rowsRead, rowsWritten },
            dimensions: { databaseId },
          })),
          d1Storage: (d.d1Storage ?? []).map(([databaseId, databaseSizeBytes]) => ({
            max: { databaseSizeBytes },
            dimensions: { databaseId },
          })),
          r2Storage: (d.r2Storage ?? []).map(([bucketName, payloadSize]) => ({
            max: { payloadSize },
            dimensions: { bucketName },
          })),
          r2Ops: (d.r2Ops ?? []).map(([actionType, bucketName, requests]) => ({
            sum: { requests },
            dimensions: { actionType, bucketName },
          })),
        },
      ],
    },
  };
}

function world() {
  const repositories = new RepositoryStore(path);
  const apps = new AppReleaseStore(path);
  const production = new AppProductionStore(path);
  const watch = new ProductionWatchStore(path);
  closers.push(() => {
    for (const one of [production, watch, apps, repositories]) one.close();
  });

  const make = (name: string, databaseId = `db-${name}`) => {
    const repository = repositories.ensure({ provider: "github", owner: "acme", name, defaultBranch: "main" });
    apps.markApp(repository.id);
    production.setAddresses(
      repository.id,
      { apiUrl: `https://api.${name}.example`, databaseId },
      "2026-12-18T00:00:00.000Z",
    );
    production.markSetupStarting(repository.id, "a".repeat(40), "2026-12-01T00:00:00.000Z");
    production.markSetup(repository.id, true);

    return repository;
  };

  const state = {
    now: t0,
    data: graphqlData({}) as unknown,
    quota: [] as QuotaLine[],
    graphqlCalls: [] as { query: string; variables: Record<string, unknown> }[],
    quotaQueries: [] as { scripts: string[]; from: number; to: number }[],
    readError: null as Error | null,
    expo: { updatesMau: 0, builds: 0 } as { updatesMau?: number; builds?: number } | Error,
    postError: null as Error | null,
    sent: [] as SlackText[],
    useCloudflare: true,
    useExpo: true,
  };
  const cloudflare = {
    account: async () => "acc",
    graphql: async (query: string, variables: Record<string, unknown>) => {
      state.graphqlCalls.push({ query, variables });
      if (state.readError) throw state.readError;
      return state.data;
    },
    quotaLines: async (_account: string, query: { scripts: string[]; from: number; to: number }) => {
      state.quotaQueries.push(query);
      return state.quota;
    },
  };
  const expo = {
    usage: async () => {
      if (state.expo instanceof Error) throw state.expo;
      return state.expo;
    },
  };
  const round = () =>
    checkUsage({
      production,
      watch,
      repositories,
      cloudflare: state.useCloudflare ? cloudflare : undefined,
      expo: state.useExpo ? expo : undefined,
      now: () => state.now,
      announce: async (text) => {
        if (state.postError) throw state.postError;
        state.sent.push(text);
      },
    });

  return { make, state, round, watch };
}

const words = (text: SlackText | undefined) => JSON.stringify(text?.blocks ?? []);

test("69 percent says nothing, 70 warns once, 75 says nothing more, 90 warns once more", async () => {
  const w = world();
  w.make("streaks");

  w.state.data = graphqlData({ workers: [["streaks-api-production", 69_000]] });
  await w.round();
  expect(w.state.sent).toHaveLength(0);

  w.state.now += day;
  w.state.data = graphqlData({ workers: [["streaks-api-production", 70_000]] });
  await w.round();
  expect(w.state.sent).toHaveLength(1);
  expect(words(w.state.sent[0])).toContain("Workers requests is at 70% of the free limit");
  expect(words(w.state.sent[0])).toContain("70,000 of 100,000 requests a day");

  w.state.now += day;
  w.state.data = graphqlData({ workers: [["streaks-api-production", 75_000]] });
  await w.round();
  expect(w.state.sent).toHaveLength(2);
});

test("the daily metric warns again the next day, but 70 then 90 on one day is a single 90 message", async () => {
  const w = world();
  w.make("streaks");
  w.state.data = graphqlData({ workers: [["streaks-api-production", 95_000]] });
  await w.round();

  expect(w.state.sent).toHaveLength(1);
  expect(words(w.state.sent[0])).toContain("is at 95%");
  expect(w.watch.warned("workers_requests", "2026-12-17", 90)).toBe(true);
  expect(w.watch.warned("workers_requests", "2026-12-17", 70)).toBe(false);
});

test("one message a day holds every metric that warns, and it has no buttons", async () => {
  const w = world();
  w.make("streaks");
  w.state.data = graphqlData({
    workers: [["streaks-api-production", 80_000]],
    d1Rows: [["db-streaks", 4_600_000, 1]],
  });
  await w.round();

  expect(w.state.sent).toHaveLength(1);
  const text = words(w.state.sent[0]);

  expect(text).toContain("Workers requests is at 80%");
  expect(text).toContain("D1 rows read is at 92%");
  expect(text).toContain("Nothing has been changed. Tell me if you want to upgrade.");
  expect(text).not.toContain('"type":"actions"');
  expect(text).not.toContain("button");
  expect(w.state.sent[0]?.text).toBe("An app is nearing a free limit.");
});

test("R2 warns at 55 percent with the line that it bills", async () => {
  const w = world();
  w.make("streaks");
  w.state.data = graphqlData({ r2Storage: [["streaks-production-files", 5_500_000_000]] });
  await w.round();

  const text = words(w.state.sent[0]);

  expect(w.state.sent).toHaveLength(1);
  expect(text).toContain("R2 charges past its free amount, so this one can cost money.");
  expect(text).toContain("R2 storage is at 55%");
  expect(text).toContain("5.5 of 10 GB");
  expect(text).toContain("$0.0185 per GB-month");
  expect(text).toContain("prices checked 2026-12-18");
  expect(text).toContain("https://developers.cloudflare.com/r2/pricing/");
});

test("R2 Class A and B are summed by the fixed list, and DeleteObject is free", async () => {
  const w = world();
  w.make("streaks");
  w.state.data = graphqlData({
    r2Ops: [
      ["PutObject", "streaks-production-files", 400_000],
      ["ListObjects", "streaks-production-files", 200_000],
      ["DeleteObject", "streaks-production-files", 900_000],
      ["GetObject", "streaks-production-files", 6_000_000],
    ],
  });
  await w.round();

  const text = words(w.state.sent[0]);

  expect(text).toContain("R2 Class A operations is at 60%");
  expect(text).toContain("600,000 of 1,000,000 operations a month");
  expect(text).toContain("R2 Class B operations is at 60%");
});

test("after a restart the same period does not warn again; the next day does", async () => {
  const w = world();
  w.make("streaks");
  w.state.data = graphqlData({ workers: [["streaks-api-production", 80_000]] });
  await w.round();
  expect(w.state.sent).toHaveLength(1);

  // A second run on the same UTC day, as after a restart: the day gate holds.
  w.state.now += 3 * hour;
  await w.round();
  expect(w.state.sent).toHaveLength(1);
  expect(w.state.graphqlCalls).toHaveLength(1);

  w.state.now += day;
  await w.round();
  expect(w.state.sent).toHaveLength(2);
});

test("a warning that was given is not given again even when the day gate is lost", async () => {
  const w = world();
  w.make("streaks");
  w.watch.recordWarning("workers_requests", "2026-12-17", 70, t0);
  w.state.data = graphqlData({ workers: [["streaks-api-production", 80_000]] });
  await w.round();

  expect(w.state.sent).toHaveLength(0);
});

test("nothing runs before 01:00 UTC, and then it runs once", async () => {
  const w = world();
  w.make("streaks");
  w.state.data = graphqlData({ workers: [["streaks-api-production", 80_000]] });
  w.state.now = Date.parse("2026-12-18T00:59:00.000Z");
  await w.round();
  expect(w.state.graphqlCalls).toHaveLength(0);

  w.state.now = Date.parse("2026-12-18T01:00:00.000Z");
  await w.round();
  await w.round();
  expect(w.state.graphqlCalls).toHaveLength(1);
});

test("the GraphQL request asks for yesterday UTC and the month so far", async () => {
  const w = world();
  w.make("streaks");
  w.state.now = Date.parse("2027-01-01T03:00:00.000Z");
  await w.round();

  expect(w.state.graphqlCalls).toHaveLength(1);
  expect(w.state.graphqlCalls[0]?.variables).toMatchObject({
    accountTag: "acc",
    day: "2026-12-31",
    dayStart: "2026-12-31T00:00:00Z",
    dayEnd: "2027-01-01T00:00:00Z",
    monthStart: "2027-01-01T00:00:00Z",
    now: "2027-01-01T03:00:00Z",
  });
  const query = w.state.graphqlCalls[0]?.query ?? "";

  for (const name of [
    "workersInvocationsAdaptive",
    "d1AnalyticsAdaptiveGroups",
    "d1StorageAdaptiveGroups",
    "r2StorageAdaptiveGroups",
    "r2OperationsAdaptiveGroups",
  ]) {
    expect(query).toContain(name);
  }
});

test("on the first of a month the monthly R2 count is the new month's, not the old one's", async () => {
  const w = world();
  w.make("streaks");
  w.state.now = Date.parse("2026-12-18T02:00:00.000Z");
  await w.round();

  expect(w.state.graphqlCalls[0]?.variables.monthStart).toBe("2026-12-01T00:00:00Z");
});

test("the top three apps are named by Worker, bucket and database, the rest are other", async () => {
  const w = world();
  w.make("alpha");
  w.make("beta");
  w.make("gamma");
  w.make("delta");
  w.state.data = graphqlData({
    workers: [
      ["alpha-api-production", 40_000],
      ["beta-api-production", 20_000],
      ["gamma-web-production", 10_000],
      ["delta-api-staging", 5_000],
      ["someone-elses-worker", 10_000],
    ],
  });
  await w.round();

  const text = words(w.state.sent[0]);

  expect(text).toContain("Most of it: alpha 47%, beta 24%, gamma 12%.");
  expect(text).not.toContain("delta");
});

test("a database is named by its stored database ID, and an unknown one is other", async () => {
  const w = world();
  w.make("alpha");
  w.state.data = graphqlData({
    d1Rows: [
      ["db-alpha", 3_000_000, 0],
      ["unknown-db", 1_000_000, 0],
    ],
  });
  await w.round();

  expect(words(w.state.sent[0])).toContain("Most of it: alpha 75%, other 25%.");
});

test("a bucket is named by the template's <slug>-production-files", async () => {
  const w = world();
  w.make("streaks");
  w.state.data = graphqlData({
    r2Storage: [
      ["streaks-production-files", 4_000_000_000],
      ["unrelated-bucket", 2_000_000_000],
    ],
  });
  await w.round();

  expect(words(w.state.sent[0])).toContain("Most of it: streaks 67%, other 33%.");
});

test("Resend comes from the newest quota line of each app; null fields are ignored", async () => {
  const w = world();
  w.make("streaks");
  w.state.quota = [
    { script: "streaks-api-production", timestamp: t0 - 2 * hour, daily: null, monthly: 2_500 },
    { script: "streaks-api-production", timestamp: t0 - 5 * hour, daily: 10, monthly: 100 },
  ];
  await w.round();

  const text = words(w.state.sent[0]);

  expect(w.state.sent).toHaveLength(1);
  expect(text).toContain("Resend emails this month is at 83%");
  expect(text).not.toContain("Resend emails today");
  expect(w.state.quotaQueries[0]?.scripts).toEqual(["streaks-api-production"]);
  expect(w.state.quotaQueries[0]?.from).toBe(t0 - 7 * day);
});

test("a Resend count from before today or this month is not used", async () => {
  const w = world();
  w.make("streaks");
  w.state.now = Date.parse("2027-01-01T02:00:00.000Z");
  w.state.quota = [
    { script: "streaks-api-production", timestamp: Date.parse("2026-12-31T22:00:00.000Z"), daily: 99, monthly: 2_900 },
  ];
  await w.round();

  expect(w.state.sent).toHaveLength(0);
});

test("an Expo shape that cannot be read is listed as could not read, and the others still warn", async () => {
  const w = world();
  w.make("streaks");
  w.state.expo = new Error("shape");
  w.state.data = graphqlData({ workers: [["streaks-api-production", 80_000]] });
  await w.round();

  const text = words(w.state.sent[0]);

  expect(text).toContain("Workers requests is at 80%");
  expect(text).toContain("Could not read: Expo usage.");
});

test("Expo at 75 percent of the free update users warns", async () => {
  const w = world();
  w.make("streaks");
  w.state.expo = { updatesMau: 750, builds: 3 };
  await w.round();

  expect(words(w.state.sent[0])).toContain("Expo update users is at 75%");
  expect(words(w.state.sent[0])).toContain("Expo Starter, $19 a month");
});

test("one failing metric group never blocks the others", async () => {
  const w = world();
  w.make("streaks");
  const good = graphqlData({ workers: [["streaks-api-production", 80_000]] });
  (good.viewer.accounts[0] as Record<string, unknown>).d1Rows = "garbage";
  w.state.data = good;
  await w.round();

  const text = words(w.state.sent[0]);

  expect(text).toContain("Workers requests is at 80%");
  expect(text).toContain("Could not read: D1 rows read, D1 rows written.");
});

test("a Cloudflare refusal lists its metrics as could not read, once, and the gate holds", async () => {
  const w = world();
  w.make("streaks");
  w.state.readError = new CloudflareReadError("Cloudflare refused the read token's request (status 403).");
  await w.round();
  await w.round();

  expect(w.state.sent).toHaveLength(1);
  expect(words(w.state.sent[0])).toContain("Could not read: Workers requests, D1 rows read");
  expect(words(w.state.sent[0])).not.toContain("403");
});

test("without a Cloudflare read token and with a production app, the Cloudflare metrics are listed as could not read", async () => {
  const w = world();
  w.make("streaks");
  w.state.useCloudflare = false;
  await w.round();

  expect(w.state.sent).toHaveLength(1);
  expect(words(w.state.sent[0])).toContain("Could not read: Workers requests");
  expect(words(w.state.sent[0])).toContain("Resend emails today");
});

test("with no production app at all, nothing is read and nothing is posted", async () => {
  const w = world();
  w.state.useCloudflare = false;
  await w.round();
  w.state.useCloudflare = true;
  w.state.now += day;
  await w.round();

  expect(w.state.sent).toHaveLength(0);
  expect(w.state.graphqlCalls).toHaveLength(0);
});

test("a refused post keeps the warnings unrecorded, so the next day tells them", async () => {
  const w = world();
  w.make("streaks");
  w.state.data = graphqlData({ workers: [["streaks-api-production", 80_000]] });
  w.state.postError = new Error("slack down");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await w.round();
  expect(w.watch.warned("workers_requests", "2026-12-17", 70)).toBe(false);

  w.state.postError = null;
  w.state.now += day;
  await w.round();
  expect(w.state.sent).toHaveLength(1);
});
