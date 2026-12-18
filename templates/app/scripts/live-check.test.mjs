import assert from "node:assert/strict";
import { test } from "node:test";
import { liveCheck } from "./live-check.mjs";

const reply =
  (status, body = "") =>
  async () =>
    new Response(body, { status });
const fast = { tries: 5, delayMs: 0 };

test('a health answer of {"ok":true} passes', async () => {
  const result = await liveCheck({
    health: "https://api.example.workers.dev/health",
    pages: [],
    fetcher: reply(200, '{"ok":true}'),
    ...fast,
  });
  assert.equal(result.ok, true);
});

test('{"ok":false}, a 500 and a network error fail after 5 tries', async () => {
  for (const make of [
    () => reply(200, '{"ok":false}'),
    () => reply(500, '{"ok":true}'),
    () => reply(200, "not json"),
    () => async () => {
      throw new Error("down");
    },
  ]) {
    let calls = 0;
    const inner = make();
    const fetcher = async (url) => {
      calls += 1;
      return inner(url);
    };
    const result = await liveCheck({ health: "https://api.example.workers.dev/health", pages: [], fetcher, ...fast });
    assert.equal(result.ok, false);
    assert.equal(calls, 5);
  }
});

test("a check that recovers on the third try passes, waiting between tries", async () => {
  let calls = 0;
  const waits = [];
  const fetcher = async () => new Response(++calls < 3 ? "no" : '{"ok":true}', { status: calls < 3 ? 503 : 200 });
  const result = await liveCheck({
    health: "https://api.example.workers.dev/health",
    pages: [],
    fetcher,
    tries: 5,
    delayMs: 10000,
    sleep: async (ms) => waits.push(ms),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(waits, [10000, 10000]);
});

test("a web page passes on 200 whatever the body, and fails on anything else", async () => {
  const health = "https://api.example.workers.dev/health";
  const pages = ["https://web.example.workers.dev/"];
  const fetcher = async (url) =>
    url.endsWith("/health") ? new Response('{"ok":true}') : new Response("<html>", { status: 200 });
  assert.equal((await liveCheck({ health, pages, fetcher, ...fast })).ok, true);
  const broken = async (url) =>
    url.endsWith("/health") ? new Response('{"ok":true}') : new Response("", { status: 404 });
  const result = await liveCheck({ health, pages, fetcher: broken, ...fast });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failed, ["https://web.example.workers.dev/"]);
});

test("the health check is not repeated once it has passed, and a second failing URL is still tried 5 times", async () => {
  const seen = [];
  const fetcher = async (url) => {
    seen.push(url);
    return url.endsWith("/health") ? new Response('{"ok":true}') : new Response("", { status: 500 });
  };
  await liveCheck({ health: "https://a.workers.dev/health", pages: ["https://w.workers.dev/"], fetcher, ...fast });
  assert.equal(seen.filter((u) => u.endsWith("/health")).length, 1);
  assert.equal(seen.filter((u) => u.startsWith("https://w.")).length, 5);
});
