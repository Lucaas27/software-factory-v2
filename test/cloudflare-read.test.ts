import { expect, test, vi } from "vitest";
import { CloudflareReadError, cloudflareRead } from "../src/releases/cloudflare-read.ts";

const token = "cf-read-token-SECRET-1234";

type Call = { url: string; init: RequestInit };

function client(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);

    return respond(call);
  }) as typeof fetch;

  return { calls, read: cloudflareRead({ token, fetcher }) };
}

const accounts = (count: number) =>
  Response.json({ success: true, errors: [], result: Array.from({ length: count }, (_, i) => ({ id: `acc${i}` })) });

test("the account is the only one the token covers, and the request carries the token as a bearer", async () => {
  const w = client(() => accounts(1));

  expect(await w.read.account()).toBe("acc0");
  expect(w.calls[0]?.url).toBe("https://api.cloudflare.com/client/v4/accounts");
  expect((w.calls[0]?.init.headers as Record<string, string>).authorization).toBe(`Bearer ${token}`);
});

test("zero or two accounts is an error in fixed words", async () => {
  for (const count of [0, 2]) {
    const w = client(() => accounts(count));
    await expect(w.read.account()).rejects.toThrow("The Cloudflare token must cover exactly one account.");
  }
});

const ok = (aggregates: unknown) =>
  Response.json({ success: true, errors: [], result: { calculations: [{ calculation: "count", aggregates }] } });

test("the telemetry query asks for counts grouped by Worker and message, with the scripts as a comma string", async () => {
  const w = client(() =>
    ok([
      {
        count: 3,
        value: 3,
        sampleInterval: 1,
        groups: [
          { key: "$metadata.service", value: "streaks-api-production" },
          { key: "$metadata.message", value: "boom 1" },
        ],
      },
    ]),
  );
  const found = await w.read.errors("acc0", {
    scripts: ["a-api-production", "a-web-production"],
    from: 1000,
    to: 5000,
  });

  expect(found).toEqual([{ script: "streaks-api-production", message: "boom 1", count: 3 }]);
  expect(w.calls[0]?.url).toBe(
    "https://api.cloudflare.com/client/v4/accounts/acc0/workers/observability/telemetry/query",
  );
  expect(w.calls[0]?.init.method).toBe("POST");

  const body = JSON.parse(String(w.calls[0]?.init.body));

  expect(body.timeframe).toEqual({ from: 1000, to: 5000 });
  expect(body.view).toBe("calculations");
  expect(typeof body.queryId).toBe("string");
  expect(body.parameters.calculations).toEqual([{ operator: "count" }]);
  expect(body.parameters.groupBys).toEqual([
    { type: "string", value: "$metadata.service" },
    { type: "string", value: "$metadata.message" },
  ]);
  expect(body.parameters.filterCombination).toBe("and");
  expect(body.parameters.filters[0]).toMatchObject({
    key: "$metadata.service",
    operation: "in",
    type: "string",
    value: "a-api-production,a-web-production",
  });
  // The two ways an event can be an error sit in one OR group.
  expect(body.parameters.filters[1]).toMatchObject({ kind: "group", filterCombination: "or" });
  expect(body.parameters.filters[1].filters).toHaveLength(2);
});

test("a group without a message still counts, as an unnamed error", async () => {
  const w = client(() =>
    ok([
      {
        count: 2,
        value: 2,
        groups: [
          { key: "$metadata.service", value: "s" },
          { key: "$metadata.message", value: null },
        ],
      },
    ]),
  );

  expect(await w.read.errors("a", { scripts: ["s"], from: 0, to: 1 })).toEqual([
    { script: "s", message: "(no message)", count: 2 },
  ]);
});

test("an answer of an unknown shape is refused in fixed words", async () => {
  for (const response of [
    Response.json({ success: true, result: { calculations: "no" } }),
    Response.json({ hello: 1 }),
    new Response("<html>", { status: 200 }),
  ]) {
    const w = client(() => response);
    await expect(w.read.errors("a", { scripts: ["s"], from: 0, to: 1 })).rejects.toThrow(
      "Cloudflare's answer was not understood.",
    );
  }
});

test("a 429 carries retryAfter in seconds", async () => {
  const w = client(() => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }));
  const error = await w.read.errors("a", { scripts: ["s"], from: 0, to: 1 }).catch((e: unknown) => e);

  expect(error).toBeInstanceOf(CloudflareReadError);
  expect((error as CloudflareReadError).retryAfter).toBe(120);
});

test("a 429 without a usable header still has a wait", async () => {
  const w = client(() => new Response("", { status: 429 }));
  const error = (await w.read.account().catch((e: unknown) => e)) as CloudflareReadError;

  expect(error.retryAfter).toBeGreaterThan(0);
});

test("no error ever holds the token", async () => {
  const bodies = [
    new Response(`bad ${token}`, { status: 401 }),
    new Response(`bad ${token}`, { status: 429, headers: { "retry-after": "5" } }),
    new Response(`bad ${token}`, { status: 200 }),
    Response.json({ success: false, errors: [{ message: token }] }),
  ];

  for (const response of bodies) {
    const w = client(() => response);
    const error = (await w.read.account().catch((e: unknown) => e)) as Error;

    expect(error).toBeInstanceOf(CloudflareReadError);
    expect(error.message).not.toContain(token);
    expect(JSON.stringify(error)).not.toContain(token);
  }

  const broken = cloudflareRead({
    token,
    fetcher: (async () => {
      throw new TypeError(`fetch failed ${token}`);
    }) as typeof fetch,
  });
  const error = (await broken.account().catch((e: unknown) => e)) as Error;

  expect(error).toBeInstanceOf(CloudflareReadError);
  expect(error.message).not.toContain(token);
});

test("graphql posts the query with its variables and returns the data", async () => {
  const w = client(() => Response.json({ data: { viewer: { x: 1 } }, errors: null }));

  expect(await w.read.graphql("query { viewer }", { a: 1 })).toEqual({ viewer: { x: 1 } });
  expect(w.calls[0]?.url).toBe("https://api.cloudflare.com/client/v4/graphql");
  expect(JSON.parse(String(w.calls[0]?.init.body))).toEqual({ query: "query { viewer }", variables: { a: 1 } });

  const bad = client(() => Response.json({ data: null, errors: [{ message: "nope" }] }));
  await expect(bad.read.graphql("q", {})).rejects.toThrow(CloudflareReadError);
});

test("a very long Retry-After is capped at an hour", async () => {
  const w = client(() => new Response("", { status: 429, headers: { "retry-after": "999999" } }));
  const error = (await w.read.account().catch((e: unknown) => e)) as CloudflareReadError;

  expect(error.retryAfter).toBe(3600);
});

const events = (list: unknown[]) => Response.json({ success: true, errors: [], result: { events: { events: list } } });

test("quotaLines asks the events view for resend-quota lines and returns them newest first", async () => {
  const line = JSON.stringify({ kind: "resend-quota", daily: 12, monthly: null });
  const w = client(() =>
    events([
      { timestamp: 1_000, $metadata: { service: "s-api-production", message: line } },
      { timestamp: 3_000, $metadata: { service: "s-api-production" }, source: { message: line } },
      { timestamp: 2_000, $metadata: { service: "s-api-production", message: "not a quota line" } },
      { timestamp: 4_000, $metadata: { service: "s-api-production", message: '{"kind":"resend-quota","daily":"x"}' } },
    ]),
  );

  expect(await w.read.quotaLines("a", { scripts: ["s-api-production"], from: 0, to: 9 })).toEqual([
    { script: "s-api-production", timestamp: 4_000, daily: null, monthly: null },
    { script: "s-api-production", timestamp: 3_000, daily: 12, monthly: null },
    { script: "s-api-production", timestamp: 1_000, daily: 12, monthly: null },
  ]);

  const body = JSON.parse(String(w.calls[0]?.init.body));

  expect(body.view).toBe("events");
  expect(body.parameters.limit).toBe(500);
  expect(JSON.stringify(body.parameters.filters)).toContain("resend-quota");
});

test("quotaLines with an answer of an unknown shape is a CloudflareReadError", async () => {
  const w = client(() => Response.json({ success: true, result: {} }));

  await expect(w.read.quotaLines("a", { scripts: ["s"], from: 0, to: 1 })).rejects.toThrow(CloudflareReadError);
});

test("quotaLines logs once when the answer is full, and not when it is not", async () => {
  const line = JSON.stringify({ kind: "resend-quota", daily: 1, monthly: 1 });
  const make = (count: number) =>
    client(() =>
      events(
        Array.from({ length: count }, (_, i) => ({
          timestamp: i,
          $metadata: { service: "s-api-production", message: line },
        })),
      ),
    );
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

  await make(499).read.quotaLines("a", { scripts: ["s-api-production"], from: 0, to: 9 });
  expect(log).not.toHaveBeenCalled();

  await make(500).read.quotaLines("a", { scripts: ["s-api-production"], from: 0, to: 9 });
  expect(log).toHaveBeenCalledTimes(1);
  expect(String(log.mock.calls[0]?.[0])).toContain("full");
  log.mockRestore();
});

test("the workers.dev name of the account is read from the account's subdomain", async () => {
  const w = client(() => Response.json({ success: true, errors: [], messages: [], result: { subdomain: "me" } }));

  expect(await w.read.subdomain("acc0")).toBe("me");
  expect(w.calls[0]?.url).toBe("https://api.cloudflare.com/client/v4/accounts/acc0/workers/subdomain");
});

test("a subdomain that is not a plain name is refused rather than put into an address", async () => {
  for (const result of [{ subdomain: "a.b" }, { subdomain: "me/../x" }, { subdomain: "" }, {}]) {
    const w = client(() => Response.json({ success: true, errors: [], result }));

    await expect(w.read.subdomain("acc0")).rejects.toThrow(CloudflareReadError);
  }
});
