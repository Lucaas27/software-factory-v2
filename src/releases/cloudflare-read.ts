import { z } from "zod";

// Reads Cloudflare with the factory's own read-only token: which account it covers, Workers Logs through the telemetry
// query, and the GraphQL analytics. Every answer is parsed, and an error carries a fixed sentence: never the token, the
// address or anything Cloudflare said, so it is safe to log.

const base = "https://api.cloudflare.com/client/v4";
// The longest an answer is waited for.
const timeoutMs = 30_000;
// A 429 without a usable Retry-After still waits this long.
const defaultRetryAfter = 60;
// A longer wait than this is not believed: error watching would stay dead for hours on one odd header.
const maxRetryAfter = 3_600;
/** The most groups one query returns. An answer this long may have left kinds out. */
export const telemetryLimit = 100;
/** How many events one quota query may return. */
export const quotaLimit = 500;

export class CloudflareReadError extends Error {
  /** Seconds to wait, set on a 429. */
  readonly retryAfter: number | undefined;

  constructor(message: string, retryAfter?: number) {
    super(message);
    this.name = "CloudflareReadError";
    this.retryAfter = retryAfter;
  }
}

export type ErrorCount = { script: string; message: string; count: number };
/** One `resend-quota` log line: when it was logged (epoch ms) and what Resend's headers said. A null field was absent. */
export type QuotaLine = { script: string; timestamp: number; daily: number | null; monthly: number | null };

const notUnderstood = "Cloudflare's answer was not understood.";

const accountsAnswer = z.object({ success: z.literal(true), result: z.array(z.object({ id: z.string().min(1) })) });
// The name that comes before workers.dev. It is put into addresses, so it must be one plain DNS label.
const subdomainAnswer = z.object({
  success: z.literal(true),
  result: z.object({ subdomain: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/) }),
});

const groupValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const telemetryAnswer = z.object({
  success: z.literal(true),
  result: z.object({
    calculations: z.array(
      z.object({
        aggregates: z.array(
          z.object({
            count: z.number(),
            groups: z.array(z.object({ key: z.string(), value: groupValue })).optional(),
          }),
        ),
      }),
    ),
  }),
});

// The events view: each event has its time in epoch milliseconds, and its text under $metadata or source. Anything else
// about an event is ignored, because the shape is not proven against a live account.
const eventsAnswer = z.object({
  success: z.literal(true),
  result: z.object({
    events: z.object({
      events: z.array(
        z.object({
          timestamp: z.number(),
          $metadata: z
            .object({ service: z.string().optional(), message: z.string().optional() })
            .passthrough()
            .optional(),
          source: z.unknown().optional(),
        }),
      ),
    }),
  }),
});

const quotaNumber = z.number().int().nonnegative().nullable().catch(null);
const quotaLine = z.object({ kind: z.literal("resend-quota"), daily: quotaNumber, monthly: quotaNumber });

/** The quota line inside a logged message: the message itself, or its `message` when Workers Logs wrapped it. */
function quotaOf(text: string | undefined, source: unknown): { daily: number | null; monthly: number | null } | null {
  const candidates = [text, typeof source === "string" ? source : undefined];

  if (typeof source === "object" && source !== null && typeof (source as { message?: unknown }).message === "string") {
    candidates.push((source as { message: string }).message);
  }

  for (const candidate of candidates) {
    if (candidate === undefined || !candidate.includes("resend-quota")) {
      continue;
    }

    try {
      const found = quotaLine.safeParse(JSON.parse(candidate));

      if (found.success) {
        return { daily: found.data.daily, monthly: found.data.monthly };
      }
    } catch {
      // Not JSON: look at the next place the text may be.
    }
  }

  return null;
}

const graphqlAnswer = z.object({
  data: z.unknown(),
  errors: z.array(z.unknown()).nullish(),
});

export function cloudflareRead(options: { token: string; fetcher?: typeof fetch }) {
  const fetcher = options.fetcher ?? fetch;

  async function call(path: string, body?: unknown): Promise<unknown> {
    let response: Response;

    try {
      response = await fetcher(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new CloudflareReadError("Cloudflare could not be reached.");
    }

    if (response.status === 429) {
      const seconds = Number(response.headers.get("retry-after"));
      await response.body?.cancel().catch(() => undefined);

      throw new CloudflareReadError(
        "Cloudflare asked to wait before the next question.",
        Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds), maxRetryAfter) : defaultRetryAfter,
      );
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);

      throw new CloudflareReadError(`Cloudflare refused the token's request (status ${response.status}).`);
    }

    try {
      return await response.json();
    } catch {
      throw new CloudflareReadError(notUnderstood);
    }
  }

  function parse<T>(schema: z.ZodType<T>, value: unknown): T {
    const found = schema.safeParse(value);

    if (!found.success) {
      throw new CloudflareReadError(notUnderstood);
    }

    return found.data;
  }

  return {
    /** The one account the token covers. */
    async account(): Promise<string> {
      const { result } = parse(accountsAnswer, await call("/accounts"));

      if (result.length !== 1) {
        throw new CloudflareReadError("The Cloudflare token must cover exactly one account.");
      }

      return (result[0] as { id: string }).id;
    },

    /** The account's workers.dev name: its Workers are at `<worker>.<this>.workers.dev`. */
    async subdomain(account: string): Promise<string> {
      const { result } = parse(
        subdomainAnswer,
        await call(`/accounts/${encodeURIComponent(account)}/workers/subdomain`),
      );

      return result.subdomain;
    },

    /**
     * How often each error message was logged by the given Workers between `from` and `to` (epoch milliseconds), in one
     * query. An event is an error when its level is `error` or the invocation ended in an exception. Both keys are
     * unproven against a live account, so both are asked for in an OR group.
     */
    async errors(account: string, query: { scripts: string[]; from: number; to: number }): Promise<ErrorCount[]> {
      const answer = parse(
        telemetryAnswer,
        await call(`/accounts/${encodeURIComponent(account)}/workers/observability/telemetry/query`, {
          queryId: "factory-errors",
          timeframe: { from: query.from, to: query.to },
          view: "calculations",
          parameters: {
            calculations: [{ operator: "count" }],
            groupBys: [
              { type: "string", value: "$metadata.service" },
              { type: "string", value: "$metadata.message" },
            ],
            filterCombination: "and",
            filters: [
              // `in` takes one comma-separated string; an array is a 400.
              { key: "$metadata.service", operation: "in", type: "string", value: query.scripts.join(",") },
              {
                kind: "group",
                filterCombination: "or",
                filters: [
                  { key: "$metadata.level", operation: "eq", type: "string", value: "error" },
                  { key: "$workers.outcome", operation: "eq", type: "string", value: "exception" },
                ],
              },
            ],
            limit: telemetryLimit,
          },
        }),
      );
      const found: ErrorCount[] = [];

      for (const aggregate of answer.result.calculations[0]?.aggregates ?? []) {
        const groups = new Map((aggregate.groups ?? []).map((group) => [group.key, group.value]));
        const script = groups.get("$metadata.service");
        const message = groups.get("$metadata.message");

        if (typeof script !== "string" || script === "" || !(aggregate.count > 0)) {
          continue;
        }

        found.push({
          script,
          message: typeof message === "string" && message !== "" ? message : "(no message)",
          count: Math.round(aggregate.count),
        });
      }

      return found;
    },

    /**
     * The `resend-quota` lines the given Workers logged between `from` and `to` (epoch milliseconds), newest first.
     * One query. The events view's filter and answer shape are unproven against a live account.
     */
    async quotaLines(account: string, query: { scripts: string[]; from: number; to: number }): Promise<QuotaLine[]> {
      const answer = parse(
        eventsAnswer,
        await call(`/accounts/${encodeURIComponent(account)}/workers/observability/telemetry/query`, {
          queryId: "factory-resend-quota",
          timeframe: { from: query.from, to: query.to },
          view: "events",
          parameters: {
            filterCombination: "and",
            filters: [
              { key: "$metadata.service", operation: "in", type: "string", value: query.scripts.join(",") },
              { key: "$metadata.message", operation: "includes", type: "string", value: "resend-quota" },
            ],
            // A busy app must not push a quiet app's line out of the answer.
            limit: quotaLimit,
          },
        }),
      );
      const found: QuotaLine[] = [];

      // Which end of the window a full answer cuts is unproven, so a full answer is said once per question.
      if (answer.result.events.events.length >= quotaLimit) {
        console.error(
          `[usage] the Resend quota answer is full at ${quotaLimit} events; older or newer lines may be missing`,
        );
      }

      for (const event of answer.result.events.events) {
        const quota = quotaOf(event.$metadata?.message, event.source);
        const script = event.$metadata?.service;

        if (quota && script) {
          found.push({ script, timestamp: event.timestamp, ...quota });
        }
      }

      return found.sort((a, b) => b.timestamp - a.timestamp);
    },

    /** One GraphQL analytics query. Returns its `data`, unparsed: the caller checks the shape it asked for. */
    async graphql(query: string, variables: Record<string, unknown>): Promise<unknown> {
      const answer = parse(graphqlAnswer, await call("/graphql", { query, variables }));

      if (answer.errors && answer.errors.length > 0) {
        throw new CloudflareReadError("Cloudflare's analytics refused the question.");
      }

      return answer.data;
    },
  };
}
