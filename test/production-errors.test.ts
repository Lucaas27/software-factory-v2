import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CloudflareReadError, type ErrorCount } from "../src/releases/cloudflare-read.ts";
import { checkErrors, errorsMemory, fingerprint } from "../src/server/production-errors.ts";
import { SlackApiError } from "../src/slack/client.ts";
import type { SlackText } from "../src/slack/messages.ts";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { ProductionWatchStore } from "../src/storage/production-watch.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";

const minute = 60_000;
const setupAt = Date.parse("2026-12-18T09:00:00.000Z");
const t0 = Date.parse("2026-12-18T10:00:00.000Z");
let dir = "";
let path = "";
const closers: (() => void)[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-errors-"));
  path = join(dir, "factory.sqlite");
});
afterEach(() => {
  for (const close of closers.splice(0)) close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const prod = (script: string, message: string, count = 1): ErrorCount => ({
  script: `${script}-production`,
  message,
  count,
});
const stag = (script: string, message: string, count = 1): ErrorCount => ({
  script: `${script}-staging`,
  message,
  count,
});

function world() {
  const repositories = new RepositoryStore(path);
  const apps = new AppReleaseStore(path);
  const production = new AppProductionStore(path);
  const watch = new ProductionWatchStore(path);
  closers.push(() => {
    for (const one of [production, watch, apps, repositories]) one.close();
  });

  const make = (name: string, setup = true, addresses: { apiUrl?: string } = { apiUrl: "https://api.x.example" }) => {
    const repository = repositories.ensure({ provider: "github", owner: "acme", name, defaultBranch: "main" });
    apps.markApp(repository.id);
    production.setAddresses(repository.id, addresses, "2026-12-18T09:00:00.000Z");

    if (setup) {
      production.markSetupStarting(repository.id, "a".repeat(40), new Date(setupAt).toISOString());
      production.markSetup(repository.id, true);
    }

    return repository;
  };

  const state = {
    now: t0,
    found: [] as ErrorCount[],
    queries: [] as { scripts: string[]; from: number; to: number }[],
    accountCalls: 0,
    readError: null as Error | null,
    postError: null as Error | null,
    sent: [] as { name: string; text: SlackText }[],
  };
  const memory = errorsMemory();
  const read = {
    account: async () => {
      state.accountCalls += 1;
      if (state.readError) throw state.readError;
      return "acc";
    },
    errors: async (_account: string, query: { scripts: string[]; from: number; to: number }) => {
      state.queries.push(query);
      if (state.readError) throw state.readError;
      return state.found;
    },
  };
  const round = () =>
    checkErrors({
      production,
      watch,
      repositories,
      read,
      memory,
      now: () => state.now,
      announce: async (repository, text) => {
        if (state.postError) throw state.postError;
        state.sent.push({ name: repository.name, text });
      },
    });
  const next = async (minutes = 15) => {
    state.now += minutes * minute;
    await round();
  };

  return { make, state, round, next, watch, memory };
}

const words = (text: SlackText) => JSON.stringify(text.blocks);

test("numbers, hex ids and UUIDs make no difference to a kind", () => {
  expect(fingerprint("s-api-production", "user 123 not found")).toBe(
    fingerprint("s-api-production", "user 456 not found"),
  );
  expect(fingerprint("s", "no row 3f2a9c1b77aa")).toBe("s:no row #");
  expect(fingerprint("s", "job 123e4567-e89b-12d3-a456-426614174000 failed")).toBe("s:job # failed");
  expect(fingerprint("s", "user 1 not found")).not.toBe(fingerprint("t", "user 1 not found"));
  expect(fingerprint("s", "x".repeat(500))).toHaveLength(200);
});

test("the first run reads from the setup time to two minutes ago, with all four scripts, and asks the account once", async () => {
  const w = world();
  w.make("streaks");
  await w.round();

  expect(w.state.queries).toEqual([
    {
      scripts: ["streaks-api-production", "streaks-web-production", "streaks-api-staging", "streaks-web-staging"],
      from: setupAt,
      to: t0 - 2 * minute,
    },
  ]);
  expect(w.state.accountCalls).toBe(1);
});

test("a first run never reads further back than 24 hours", async () => {
  const w = world();
  w.make("streaks");
  w.state.now = t0 + 72 * 60 * minute;
  await w.round();

  expect(w.state.queries[0]?.from).toBe(w.state.now - 2 * minute - 24 * 60 * minute);
});

test("nothing is asked again before 15 minutes have passed since the stored cursor", async () => {
  const w = world();
  w.make("streaks");
  await w.round();
  await w.next(1);
  await w.next(13);
  expect(w.state.queries).toHaveLength(1);
  await w.next(1);
  expect(w.state.queries).toHaveLength(2);
  expect(w.state.queries[1]?.from).toBe(t0 - 2 * minute);
  expect(w.state.accountCalls).toBe(1);
});

test("a new production kind is one message with its count; the same kind later says nothing", async () => {
  const w = world();
  w.make("streaks");
  w.state.found = [prod("streaks-api", "user 12 not found", 40), prod("streaks-api", "user 99 not found", 2)];
  await w.round();

  expect(w.state.sent).toHaveLength(1);
  expect(w.state.sent[0]?.text.text).toBe("New errors in production.");
  expect(words(w.state.sent[0]?.text as SlackText)).toContain("New errors in streaks production.");
  expect(words(w.state.sent[0]?.text as SlackText)).toContain("user 12 not found — 42 times (API)");

  await w.next();
  expect(w.state.sent).toHaveLength(1);
  expect(w.watch.unannounced("x", "production")).toEqual([]);
});

test("a kind seen once is told as one time, and the web Worker is told as web", async () => {
  const w = world();
  w.make("streaks");
  w.state.found = [prod("streaks-web", "render failed", 1)];
  await w.round();

  expect(words(w.state.sent[0]?.text as SlackText)).toContain("render failed — 1 time (web)");
});

test("seven new kinds give five lines and 'and 2 more kinds.'", async () => {
  const w = world();
  w.make("streaks");
  w.state.found = Array.from({ length: 7 }, (_, i) =>
    prod("streaks-api", `kind${String.fromCharCode(97 + i)} broke`, 10 - i),
  );
  await w.round();

  const text = words(w.state.sent[0]?.text as SlackText);

  expect(text.match(/ times \(API\)/g)).toHaveLength(5);
  expect(text).toContain("and 2 more kinds.");
});

test("kinds the post left out are not told again later", async () => {
  const w = world();
  w.make("streaks");
  w.state.found = Array.from({ length: 7 }, (_, i) => prod("streaks-api", `kind${String.fromCharCode(97 + i)} broke`));
  await w.round();
  await w.next();

  expect(w.state.sent).toHaveLength(1);
});

test("staging kinds are recorded and never posted", async () => {
  const w = world();
  const repository = w.make("streaks");
  w.state.found = [stag("streaks-api", "staging only broke", 3)];
  await w.round();

  expect(w.state.sent).toEqual([]);
  expect(w.watch.newStagingKindSince(repository.id, 0)).toBe(true);
  expect(w.watch.cursor(repository.id, "production")).toBe(t0 - 2 * minute);
});

test("a kind first seen on staging is still new on production", async () => {
  const w = world();
  w.make("streaks");
  w.state.found = [stag("streaks-api", "same words")];
  await w.round();
  w.state.found = [prod("streaks-api", "same words")];
  await w.next();

  expect(w.state.sent).toHaveLength(1);
});

test("the cursor stays when Slack refuses, and the kinds are told on the next check", async () => {
  const w = world();
  const repository = w.make("streaks");
  w.state.found = [prod("streaks-api", "boom", 5)];
  w.state.postError = new SlackApiError("ratelimited");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await w.round();

  expect(w.watch.cursor(repository.id, "production")).toBeNull();
  expect(w.state.sent).toEqual([]);

  // Not asked again before the next 15-minute check, so a Slack outage is not a query every minute.
  w.state.postError = null;
  await w.next(1);
  expect(w.state.queries).toHaveLength(1);
  await w.next(15);

  expect(w.state.queries).toHaveLength(2);
  expect(w.state.queries[1]?.from).toBe(setupAt);
  expect(w.state.sent).toHaveLength(1);
  // The count is the window's, not the one stored twice.
  expect(words(w.state.sent[0]?.text as SlackText)).toContain("boom — 5 times (API)");
  expect(w.watch.cursor(repository.id, "production")).toBe(w.state.now - 2 * minute);
});

test("a message Slack will never take is logged once, the kinds are let go and the cursor moves on", async () => {
  const w = world();
  const repository = w.make("streaks");
  w.state.found = [prod("streaks-api", "boom")];
  w.state.postError = new SlackApiError("invalid_blocks");
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await w.round();

  expect(w.watch.cursor(repository.id, "production")).toBe(t0 - 2 * minute);
  expect(w.watch.unannounced(repository.id, "production")).toEqual([]);
  expect(log).toHaveBeenCalledTimes(1);
  expect(String(log.mock.calls[0]?.[0])).toContain("invalid_blocks");
});

test("a phone report is shown as the phone's message", async () => {
  const w = world();
  w.make("streaks");
  w.state.found = [
    prod(
      "streaks-api",
      JSON.stringify({
        kind: "phone-error",
        message: "Cannot read x of undefined",
        stack: "at a (b.js:1)",
        fatal: true,
      }),
      4,
    ),
  ];
  await w.round();

  const text = words(w.state.sent[0]?.text as SlackText);

  expect(text).toContain("Phone: Cannot read x of undefined — 4 times (API)");
  expect(text).not.toContain("stack");
  expect(text).not.toContain("phone-error");
});

test("text from the logs is plain, on one line and cut at 200 characters", async () => {
  const w = world();
  w.make("streaks");
  w.state.found = [prod("streaks-api", `<!channel> *bold* <https://evil.example|click>\nline two ${"z".repeat(400)}`)];
  await w.round();

  const blocks = (w.state.sent[0]?.text as SlackText).blocks as {
    text: { type: string; text: string; emoji?: boolean };
  }[];

  expect(blocks.every((block) => block.text.type === "plain_text" && block.text.emoji === false)).toBe(true);

  const line = blocks.map((block) => block.text.text).find((value) => value.includes("(API)"));

  expect(line).not.toContain("\n");
  expect(line?.split(" — ")[0]?.length).toBeLessThanOrEqual(200);
});

test("an app whose production is not set up, or without addresses, is skipped without a word", async () => {
  const w = world();
  w.make("a-fresh", false);
  w.make("no-address", true, {});
  w.state.found = [prod("a-fresh-api", "boom")];
  await w.round();

  expect(w.state.queries).toEqual([]);
  expect(w.state.sent).toEqual([]);
  expect(w.state.accountCalls).toBe(0);
});

test("one query per app, and one app's trouble does not stop the next", async () => {
  const w = world();
  w.make("one");
  w.make("two");
  w.state.found = [prod("two-api", "boom")];
  await w.round();

  expect(w.state.queries).toHaveLength(2);
  expect(w.state.sent.map((s) => s.name)).toEqual(["two"]);
});

test("a Cloudflare refusal is logged once an hour per cause, pauses every check, and the cursor stays", async () => {
  const w = world();
  const repository = w.make("streaks");
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  w.state.readError = new CloudflareReadError("Cloudflare refused the read token's request (status 403).");
  await w.round();
  await w.next(1);
  await w.next(1);

  expect(w.state.accountCalls).toBe(1);
  expect(log).toHaveBeenCalledTimes(1);
  expect(String(log.mock.calls[0]?.[0])).toContain("status 403");
  expect(w.watch.cursor(repository.id, "production")).toBeNull();

  // Fixed: the checks carry on from where they stopped.
  w.state.readError = null;
  w.state.found = [prod("streaks-api", "boom")];
  await w.next(10);

  expect(w.state.sent).toHaveLength(1);
  expect(w.state.queries.at(-1)?.from).toBe(setupAt);
});

test("a 429 waits for its retryAfter and is not retried in a loop", async () => {
  const w = world();
  w.make("streaks");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  w.state.readError = new CloudflareReadError("Cloudflare asked to wait before the next question.", 600);
  await w.round();
  w.state.readError = null;
  await w.next(9);
  expect(w.state.queries).toHaveLength(0);
  await w.next(2);
  expect(w.state.queries).toHaveLength(1);
});

test("a cursor 10 days old reads only the last 24 hours and moves on", async () => {
  const w = world();
  const repository = w.make("streaks");
  w.watch.setCursor(repository.id, "production", t0 - 10 * 24 * 60 * minute);
  await w.round();

  expect(w.state.queries[0]?.from).toBe(t0 - 2 * minute - 24 * 60 * minute);
  expect(w.watch.cursor(repository.id, "production")).toBe(t0 - 2 * minute);
});

test("a web error is told as web even when the app name has digits", async () => {
  const w = world();
  w.make("app2");
  w.state.found = [prod("app2-web", "render broke", 2)];
  await w.round();

  expect(words(w.state.sent[0]?.text as SlackText)).toContain("(web)");
});

test("an answer as long as the limit is logged once an hour", async () => {
  const w = world();
  w.make("streaks");
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  w.state.found = Array.from({ length: 100 }, (_, i) =>
    prod("streaks-api", `k${String.fromCharCode(97 + (i % 26))}${"x".repeat(i)}`),
  );
  await w.round();
  await w.next();

  expect(log.mock.calls.filter((c) => String(c[0]).includes("may be missing"))).toHaveLength(1);
});
