import { expect, test } from "vitest";
import { ExpoReadError, expoRead } from "../src/releases/expo-read.ts";

type Call = { body: { query: string; variables: Record<string, unknown> }; auth: string | null };

function fake(answers: unknown[]) {
  const calls: Call[] = [];
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      body: JSON.parse(String(init?.body)),
      auth: new Headers(init?.headers).get("authorization"),
    });
    const next = answers.shift();

    if (next instanceof Error) throw next;

    return new Response(JSON.stringify(next), { status: 200 });
  }) as typeof fetch;

  return { calls, fetcher };
}

const me = { data: { meActor: { accounts: [{ id: "acc1", name: "acme" }] } } };
const usage = (plan: unknown[], updates: unknown[]) => ({
  data: {
    account: {
      byId: { usageMetrics: { EAS_BUILD: { planMetrics: plan }, EAS_UPDATE: { planMetrics: updates } } },
    },
  },
});

test("it reads the update users and the builds of the billing period", async () => {
  const { calls, fetcher } = fake([
    me,
    usage(
      [{ serviceMetric: "BUILDS", metricType: "BUILD", value: 7, limit: 30 }],
      [
        { serviceMetric: "UNIQUE_UPDATERS", metricType: "UPDATE", value: 640, limit: 1000 },
        { serviceMetric: "BANDWIDTH_USAGE", metricType: "BANDWIDTH", value: 5, limit: 10 },
      ],
    ),
  ]);

  await expect(expoRead({ token: "t", fetcher }).usage()).resolves.toEqual({ updatesMau: 640, builds: 7 });
  expect(calls[0]?.auth).toBe("Bearer t");
  expect(calls[1]?.body.variables.accountId).toBe("acc1");
  expect(typeof calls[1]?.body.variables.currentDate).toBe("string");
});

test("a field that is missing is left out, and the others are kept", async () => {
  const { fetcher } = fake([me, usage([], [{ serviceMetric: "UNIQUE_UPDATERS", value: 12 }])]);

  await expect(expoRead({ token: "t", fetcher }).usage()).resolves.toEqual({ updatesMau: 12 });
});

test("an answer of an unknown shape is an ExpoReadError with a fixed sentence", async () => {
  for (const answer of [
    { data: null },
    { errors: [{ message: "secret detail" }] },
    "nope",
    { data: { account: {} } },
  ]) {
    const { fetcher } = fake([me, answer]);
    const error = await expoRead({ token: "t", fetcher })
      .usage()
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ExpoReadError);
    expect((error as Error).message).not.toContain("secret");
  }
});

test("no account, a network failure and a refusal are ExpoReadErrors too", async () => {
  const none = fake([{ data: { meActor: { accounts: [] } } }]);
  await expect(expoRead({ token: "t", fetcher: none.fetcher }).usage()).rejects.toBeInstanceOf(ExpoReadError);

  const down = fake([new Error("boom token=abc")]);
  const error = await expoRead({ token: "t", fetcher: down.fetcher })
    .usage()
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ExpoReadError);
  expect((error as Error).message).not.toContain("abc");

  const refused = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
  await expect(expoRead({ token: "t", fetcher: refused }).usage()).rejects.toBeInstanceOf(ExpoReadError);
});
