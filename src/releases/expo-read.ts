import { z } from "zod";

// Reads Expo's usage with the factory's own robot token (viewer role). Expo documents no usage API, so this asks what
// `eas account:usage` asks (eas-cli's AccountQuery, checked 2026-12-18) and trusts nothing about the answer: every
// field is optional, and an answer that is not understood is an ExpoReadError with a fixed sentence, never the token,
// the address or anything Expo said.

const endpoint = "https://api.expo.dev/graphql";
const timeoutMs = 30_000;

export class ExpoReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpoReadError";
  }
}

export type ExpoUsage = { updatesMau?: number; builds?: number };

const notUnderstood = "Expo's answer was not understood.";

const accountsQuery = "query Accounts { meActor { accounts { id name } } }";
// The same fields as eas-cli's AccountFullUsage query, cut to the two services the factory warns about.
const usageQuery = `query AccountUsage($accountId: String!, $currentDate: DateTime!) {
  account {
    byId(accountId: $accountId) {
      usageMetrics {
        EAS_BUILD: byBillingPeriod(date: $currentDate, service: BUILDS) {
          planMetrics { service serviceMetric metricType value limit }
        }
        EAS_UPDATE: byBillingPeriod(date: $currentDate, service: UPDATES) {
          planMetrics { service serviceMetric metricType value limit }
        }
      }
    }
  }
}`;

const accountsAnswer = z.object({
  data: z.object({ meActor: z.object({ accounts: z.array(z.object({ id: z.string().min(1) })) }) }),
});
const metric = z.object({ serviceMetric: z.string().optional(), value: z.number().nullish() });
const group = z.object({ planMetrics: z.array(metric) }).nullish();
const usageAnswer = z.object({
  data: z.object({
    account: z.object({
      byId: z.object({ usageMetrics: z.object({ EAS_BUILD: group.optional(), EAS_UPDATE: group.optional() }) }),
    }),
  }),
});

export function expoRead(options: { token: string; fetcher?: typeof fetch }) {
  const fetcher = options.fetcher ?? fetch;

  async function ask<T>(schema: z.ZodType<T>, query: string, variables: Record<string, unknown>): Promise<T> {
    let response: Response;

    try {
      response = await fetcher(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ExpoReadError("Expo could not be reached.");
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);

      throw new ExpoReadError(`Expo refused the read token's request (status ${response.status}).`);
    }

    let body: unknown;

    try {
      body = await response.json();
    } catch {
      throw new ExpoReadError(notUnderstood);
    }

    const found = schema.safeParse(body);

    if (!found.success) {
      throw new ExpoReadError(notUnderstood);
    }

    return found.data;
  }

  return {
    /** Update users and builds of the account's current billing period. Fields Expo did not give are left out. */
    async usage(): Promise<ExpoUsage> {
      const accounts = await ask(accountsAnswer, accountsQuery, {});
      const account = accounts.data.meActor.accounts[0];

      if (!account) {
        throw new ExpoReadError("The Expo read token has no account.");
      }

      const answer = await ask(usageAnswer, usageQuery, {
        accountId: account.id,
        currentDate: new Date().toISOString(),
      });
      const { EAS_BUILD, EAS_UPDATE } = answer.data.account.byId.usageMetrics;
      const metricValue = (planMetrics: z.infer<typeof metric>[] | undefined, name: string) => {
        const found = planMetrics?.find((one) => one.serviceMetric === name);

        return typeof found?.value === "number" ? found.value : undefined;
      };
      const updatesMau = metricValue(EAS_UPDATE?.planMetrics, "UNIQUE_UPDATERS");
      const builds = metricValue(EAS_BUILD?.planMetrics, "BUILDS");

      if (updatesMau === undefined && builds === undefined) {
        throw new ExpoReadError(notUnderstood);
      }

      return { ...(updatesMau === undefined ? {} : { updatesMau }), ...(builds === undefined ? {} : { builds }) };
    },
  };
}
