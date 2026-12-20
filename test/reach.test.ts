import { expect, test, vi } from "vitest";
import { reachChecker } from "../src/server/reach.ts";

const answer = (status: number) =>
  vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("body", { status }));

test("an address that answers 2xx answers, and the body is never read", async () => {
  const fetcher = answer(200);
  const reach = reachChecker({ fetcher });

  expect(await reach("https://a.me.workers.dev/health")).toEqual({ state: "answers", status: 200 });
  expect(String(fetcher.mock.calls[0]?.[0])).toBe("https://a.me.workers.dev/health");
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: "GET", redirect: "manual" });
});

test("a 404 or a 500 is no answer, with the status kept", async () => {
  expect(await reachChecker({ fetcher: answer(404) })("https://a.me.workers.dev/")).toEqual({
    state: "no_answer",
    status: 404,
  });
  expect(await reachChecker({ fetcher: answer(500) })("https://a.me.workers.dev/")).toEqual({
    state: "no_answer",
    status: 500,
  });
});

test("a network failure is no answer with no status", async () => {
  const fetcher = vi.fn(async () => {
    throw new Error("down");
  });

  expect(await reachChecker({ fetcher })("https://a.me.workers.dev/")).toEqual({ state: "no_answer", status: null });
});

test("the same address is asked once for a short while, then again", async () => {
  const fetcher = answer(200);
  let now = 1_000;
  const reach = reachChecker({ fetcher, now: () => now, ttlMs: 30_000 });

  await reach("https://a.me.workers.dev/");
  now += 10_000;
  await reach("https://a.me.workers.dev/");
  expect(fetcher).toHaveBeenCalledTimes(1);
  now += 25_000;
  await reach("https://a.me.workers.dev/");
  expect(fetcher).toHaveBeenCalledTimes(2);
});
