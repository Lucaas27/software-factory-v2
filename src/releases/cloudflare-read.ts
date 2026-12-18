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

const notUnderstood = "Cloudflare's answer was not understood.";

const accountsAnswer = z.object({ success: z.literal(true), result: z.array(z.object({ id: z.string().min(1) })) });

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

      throw new CloudflareReadError(`Cloudflare refused the read token's request (status ${response.status}).`);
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
        throw new CloudflareReadError("The Cloudflare read token must cover exactly one account.");
      }

      return (result[0] as { id: string }).id;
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
