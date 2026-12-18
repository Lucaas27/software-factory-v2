import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { checkUptime, watchableHost } from "../src/server/production-uptime.ts";
import type { SlackText } from "../src/slack/messages.ts";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { ProductionWatchStore } from "../src/storage/production-watch.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";

const minute = 60_000;
const t0 = Date.parse("2026-12-18T10:00:00.000Z");
let dir = "";
let path = "";
const closers: (() => void)[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-uptime-"));
  path = join(dir, "factory.sqlite");
});
afterEach(() => {
  for (const close of closers.splice(0)) close();
  rmSync(dir, { recursive: true, force: true });
});

type Answer = { status: number; body?: string } | "timeout" | "refused" | "redirect" | "huge" | "bodytimeout";
const pulled = { bytes: 0, cancelled: false };

function world() {
  const repositories = new RepositoryStore(path);
  const apps = new AppReleaseStore(path);
  const production = new AppProductionStore(path);
  const watch = new ProductionWatchStore(path);
  closers.push(() => {
    for (const one of [production, watch, apps, repositories]) one.close();
  });

  const make = (name: string, setup: boolean, addresses: { apiUrl?: string; webUrl?: string }) => {
    const repository = repositories.ensure({ provider: "github", owner: "acme", name, defaultBranch: "main" });
    apps.markApp(repository.id);
    production.setAddresses(repository.id, addresses, "2026-12-18T09:00:00.000Z");

    if (setup) {
      production.markSetupStarting(repository.id, "a".repeat(40), "2026-12-18T09:00:00.000Z");
      production.markSetup(repository.id, true);
    }

    return repository;
  };

  pulled.bytes = 0;
  pulled.cancelled = false;
  const answers = new Map<string, Answer>();
  const asked: { url: string; redirect: string | undefined; signal: boolean }[] = [];
  const sent: { name: string; text: SlackText }[] = [];
  const state = { now: t0, postFails: false };

  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const key = String(url);
    asked.push({ url: key, redirect: init?.redirect, signal: init?.signal instanceof AbortSignal });
    const answer = answers.get(key) ?? { status: 200, body: key.endsWith("/health") ? '{"ok":true}' : "<html>" };

    if (answer === "timeout") throw new DOMException("timed out", "TimeoutError");
    if (answer === "refused") throw new TypeError("fetch failed");
    if (answer === "huge" || answer === "bodytimeout") {
      const chunk = new Uint8Array(65_536).fill(32);
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (answer === "bodytimeout") {
            controller.error(new DOMException("timed out", "TimeoutError"));
            return;
          }
          // Five megabytes in all, unless the reader stops.
          if (sent >= 80) return controller.close();
          sent += 1;
          pulled.bytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          pulled.cancelled = true;
        },
      });

      return new Response(stream, { status: 200 });
    }
    if (answer === "redirect") return new Response(null, { status: 302, headers: { location: "https://x.test" } });

    return new Response(answer.body ?? "", { status: answer.status });
  }) as typeof fetch;

  const round = () =>
    checkUptime({
      production,
      watch,
      repositories,
      fetcher,
      now: () => state.now,
      announce: async (repository, text) => {
        if (state.postFails) throw new Error("slack down");
        sent.push({ name: repository.name, text });
      },
    });
  const next = async (minutes = 1) => {
    state.now += minutes * minute;
    await round();
  };

  return { make, answers, asked, sent, state, round, next, watch, repositories };
}

const lines = (text: SlackText) => JSON.stringify(text.blocks);
const api = "https://api.streaks.example";
const web = "https://streaks.example";

test("a healthy app produces no messages, and each check uses a timeout and does not follow redirects", async () => {
  const w = world();
  w.make("streaks", true, { apiUrl: api, webUrl: web });
  await w.round();
  await w.next();

  expect(w.sent).toEqual([]);
  expect(w.asked.map((a) => a.url).sort()).toEqual([`${api}/health`, `${api}/health`, `${web}/`, `${web}/`]);
  expect(w.asked.every((a) => a.redirect === "manual" && a.signal)).toBe(true);
});

test("one failure says nothing, two say down once, a third says nothing more", async () => {
  const w = world();
  w.make("streaks", true, { apiUrl: api });
  w.answers.set(`${api}/health`, { status: 503 });
  await w.round();
  expect(w.sent).toEqual([]);
  await w.next();
  expect(w.sent).toHaveLength(1);
  expect(w.sent[0]?.text.text).toBe("Production is down.");
  expect(lines(w.sent[0]?.text as SlackText)).toContain(
    "streaks production is down. The API has not answered for 2 minutes: status 503.",
  );
  await w.next();
  await w.next();
  expect(w.sent).toHaveLength(1);
});

test("recovery says back once, with the minutes", async () => {
  const w = world();
  w.make("streaks", true, { apiUrl: api, webUrl: web });
  w.answers.set(`${web}/`, { status: 500 });
  await w.round();
  await w.next();
  expect(lines(w.sent[0]?.text as SlackText)).toContain("The web app has not answered");
  w.answers.delete(`${web}/`);
  await w.next(4);
  expect(w.sent).toHaveLength(2);
  expect(lines(w.sent[1]?.text as SlackText)).toContain(
    "streaks production is back. The web app answers again after 5 minutes.",
  );
  await w.next();
  expect(w.sent).toHaveLength(2);
});

test("a restart between the down and the up still gives the back message", async () => {
  const w = world();
  w.make("streaks", true, { apiUrl: api });
  w.answers.set(`${api}/health`, "refused");
  await w.round();
  await w.next();
  expect(lines(w.sent[0]?.text as SlackText)).toContain("could not connect");
  // A new round object over the same database is a restart: nothing is kept in memory.
  w.answers.delete(`${api}/health`);
  await w.next(2);
  expect(w.sent).toHaveLength(2);
  expect(w.sent[1]?.text.text).toBe("Production is back.");
});

test("timeouts, ok:false bodies and redirects are failures", async () => {
  for (const [answer, reason] of [
    ["timeout", "timed out"],
    [{ status: 200, body: '{"ok":false}' }, "status 200"],
    [{ status: 200, body: "not json" }, "status 200"],
    ["redirect", "status 302"],
  ] as [Answer, string][]) {
    rmSync(path, { force: true });
    for (const close of closers.splice(0)) close();
    const w = world();
    w.make("streaks", true, { apiUrl: api });
    w.answers.set(`${api}/health`, answer);
    await w.round();
    await w.next();
    expect(w.sent).toHaveLength(1);
    expect(lines(w.sent[0]?.text as SlackText)).toContain(`: ${reason}.`);
  }
});

test("an app whose setup is not done, or without an API address, is skipped", async () => {
  const w = world();
  w.make("early", false, { apiUrl: api });
  w.make("noaddress", true, {});
  await w.round();
  await w.next();
  expect(w.asked).toEqual([]);
});

test("one app's fetch throwing does not stop another app", async () => {
  const w = world();
  w.make("one", true, { apiUrl: "https://one.example" });
  w.make("two", true, { apiUrl: "https://two.example" });
  w.answers.set("https://one.example/health", "refused");
  w.answers.set("https://two.example/health", { status: 500 });
  await w.round();
  await w.next();
  expect(w.sent.map((s) => s.name).sort()).toEqual(["one", "two"]);
});

test("a down post Slack refused is tried again next minute, and back is silent if down never went out", async () => {
  const w = world();
  w.make("streaks", true, { apiUrl: api });
  w.answers.set(`${api}/health`, { status: 503 });
  w.state.postFails = true;
  await w.round();
  await w.next();
  await w.next();
  expect(w.sent).toEqual([]);
  w.state.postFails = false;
  await w.next();
  expect(w.sent).toHaveLength(1);
  expect(w.sent[0]?.text.text).toBe("Production is down.");
});

test("a down that never reached Slack ends silently when the app recovers", async () => {
  const w = world();
  w.make("streaks", true, { apiUrl: api });
  w.answers.set(`${api}/health`, { status: 503 });
  w.state.postFails = true;
  await w.round();
  await w.next();
  w.answers.delete(`${api}/health`);
  w.state.postFails = false;
  await w.next();
  await w.next();
  expect(w.sent).toEqual([]);
  expect(w.watch.uptime(w.repositories.list()[0]?.id as string, "api")).toMatchObject({
    failures: 0,
    announcedDown: false,
  });
});

test("a back post Slack refused is tried again next minute", async () => {
  const w = world();
  w.make("streaks", true, { apiUrl: api });
  w.answers.set(`${api}/health`, { status: 503 });
  await w.round();
  await w.next();
  expect(w.sent).toHaveLength(1);
  w.answers.delete(`${api}/health`);
  w.state.postFails = true;
  await w.next();
  await w.next();
  expect(w.sent).toHaveLength(1);
  w.state.postFails = false;
  await w.next();
  expect(w.sent).toHaveLength(2);
  expect(w.sent[1]?.text.text).toBe("Production is back.");
  await w.next();
  expect(w.sent).toHaveLength(2);
});

test("a 5 MB health body fails after a bounded read", async () => {
  const w = world();
  w.make("streaks", true, { apiUrl: api });
  w.answers.set(`${api}/health`, "huge");
  await w.round();
  await w.next();
  expect(w.sent).toHaveLength(1);
  expect(lines(w.sent[0]?.text as SlackText)).toContain(": status 200.");
  expect(pulled.cancelled).toBe(true);
  expect(pulled.bytes).toBeLessThan(1_000_000);
});

test("a timeout while the body is read says timed out", async () => {
  const w = world();
  w.make("streaks", true, { apiUrl: api });
  w.answers.set(`${api}/health`, "bodytimeout");
  await w.round();
  await w.next();
  expect(lines(w.sent[0]?.text as SlackText)).toContain(": timed out.");
});

test("only public host names are fetched", async () => {
  expect(watchableHost("https://api.streaks.example")).toBe(true);
  for (const bad of [
    "http://localhost:8787",
    "https://api.localhost",
    "https://127.0.0.1",
    "https://10.0.0.5/x",
    "https://[::1]/",
    "https://[fd00::1]",
    "https://intranet",
    "https://2130706433",
    "not a url",
  ]) {
    expect([bad, watchableHost(bad)]).toEqual([bad, false]);
  }

  const w = world();
  w.make("local", true, { apiUrl: "http://127.0.0.1:8787", webUrl: "https://intranet" });
  await w.round();
  await w.next();
  expect(w.asked).toEqual([]);
});

test("a post that throws for one app does not stop the next app", async () => {
  const w = world();
  w.make("one", true, { apiUrl: "https://one.example" });
  w.make("two", true, { apiUrl: "https://two.example" });
  w.answers.set("https://one.example/health", { status: 500 });
  w.answers.set("https://two.example/health", { status: 500 });
  const sent: string[] = [];
  const deps = {
    production: new AppProductionStore(path),
    watch: new ProductionWatchStore(path),
    repositories: w.repositories,
    fetcher: (async () => new Response("", { status: 500 })) as typeof fetch,
    now: () => t0,
    announce: async (repository: { name: string }) => {
      if (repository.name === "one") throw new Error("slack down");
      sent.push(repository.name);
    },
  };
  closers.push(
    () => deps.production.close(),
    () => deps.watch.close(),
  );
  await checkUptime(deps);
  await checkUptime({ ...deps, now: () => t0 + minute });
  expect(sent).toEqual(["two"]);
});
