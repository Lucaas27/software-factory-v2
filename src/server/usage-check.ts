import { z } from "zod";
import { CloudflareReadError, type QuotaLine } from "../releases/cloudflare-read.ts";
import { type FreeLimit, freeLimits, r2ClassA, r2ClassB, r2FreeOperations } from "../releases/free-limits.ts";
import { type UsageWarning, usageMessage } from "../slack/messages.ts";
import type { AppProductionStore } from "../storage/app-production.ts";
import type { ProductionWatchStore } from "../storage/production-watch.ts";
import { slugOf } from "./app-template.ts";
import { workerName } from "./production-errors.ts";
import { cause } from "./release-watch.ts";

// Once a day, after 01:00 UTC so that yesterday's analytics are complete, the factory reads how much of each free limit
// the Cloudflare account, Resend and Expo have used, and tells Slack about every metric that reached 70% or 90% (50% for
// R2, which bills instead of refusing). It only suggests an upgrade. Which day ran and which warnings were given are in
// the database, so a restart repeats nothing. Each Cloudflare dataset has its own GraphQL query, so one wrong field costs
// only its own metrics; Resend has one telemetry query (a second, wider one only when yesterday has no line).

const dayMs = 24 * 60 * 60_000;
const startHour = 1;
// Looked at only when yesterday has no Resend line at all, for the monthly count.
const quotaLookBackMs = 7 * dayMs;
const topApps = 3;
const nameMax = 60;
// The day gate is a row in the warnings table that no real metric uses.
const gateMetric = "usage_check";
const tryMetric = "usage_check_try";

type Repository = { id: string; name: string };

export type UsageDeps = {
  production: Pick<AppProductionStore, "watchable" | "production">;
  watch: Pick<ProductionWatchStore, "warned" | "recordWarning">;
  repositories: { list(): Repository[] };
  /** Absent without the Cloudflare read token. */
  cloudflare:
    | {
        account(): Promise<string>;
        graphql(query: string, variables: Record<string, unknown>): Promise<unknown>;
        quotaLines(account: string, query: { scripts: string[]; from: number; to: number }): Promise<QuotaLine[]>;
      }
    | undefined;
  /** Absent without the Expo read token. */
  expo: { usage(): Promise<{ updatesMau?: number; builds?: number }> } | undefined;
  now: () => number;
  /** Tells the owner. Throws when Slack does not take it. */
  announce: (text: ReturnType<typeof usageMessage>) => Promise<void>;
};

// One query per dataset, so a field Cloudflare refuses loses only its own metrics. Each declares only the variables it uses.
const wrap = (declared: string, field: string) =>
  `query Usage($accountTag: string!, ${declared}) { viewer { accounts(filter: { accountTag: $accountTag }) { ${field} } } }`;
const groupQueries = {
  workers: {
    vars: ["dayStart", "dayEnd"],
    query: wrap(
      "$dayStart: Time!, $dayEnd: Time!",
      "workers: workersInvocationsAdaptive(limit: 10000, filter: { datetime_geq: $dayStart, datetime_lt: $dayEnd }) { sum { requests } dimensions { scriptName } }",
    ),
  },
  d1Rows: {
    vars: ["day"],
    query: wrap(
      "$day: Date!",
      "d1Rows: d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $day, date_leq: $day }) { sum { rowsRead rowsWritten } dimensions { databaseId } }",
    ),
  },
  d1Storage: {
    vars: ["day", "today"],
    query: wrap(
      "$day: Date!, $today: Date!",
      "d1Storage: d1StorageAdaptiveGroups(limit: 10000, filter: { date_geq: $day, date_leq: $today }) { max { databaseSizeBytes } dimensions { databaseId } }",
    ),
  },
  r2Storage: {
    vars: ["dayStart", "now"],
    query: wrap(
      "$dayStart: Time!, $now: Time!",
      "r2Storage: r2StorageAdaptiveGroups(limit: 10000, filter: { datetime_geq: $dayStart, datetime_leq: $now }) { max { payloadSize } dimensions { bucketName } }",
    ),
  },
  r2Ops: {
    vars: ["monthStart", "now"],
    query: wrap(
      "$monthStart: Time!, $now: Time!",
      "r2Ops: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $monthStart, datetime_leq: $now }) { sum { requests } dimensions { actionType bucketName } }",
    ),
  },
} as const;

const num = z.number().finite().nonnegative();
const groups = {
  workers: z.array(z.object({ sum: z.object({ requests: num }), dimensions: z.object({ scriptName: z.string() }) })),
  d1Rows: z.array(
    z.object({ sum: z.object({ rowsRead: num, rowsWritten: num }), dimensions: z.object({ databaseId: z.string() }) }),
  ),
  d1Storage: z.array(
    z.object({ max: z.object({ databaseSizeBytes: num }), dimensions: z.object({ databaseId: z.string() }) }),
  ),
  r2Storage: z.array(
    z.object({ max: z.object({ payloadSize: num }), dimensions: z.object({ bucketName: z.string() }) }),
  ),
  r2Ops: z.array(
    z.object({
      sum: z.object({ requests: num }),
      dimensions: z.object({ actionType: z.string(), bucketName: z.string() }),
    }),
  ),
};
const accountsData = z.object({ viewer: z.object({ accounts: z.array(z.record(z.string(), z.unknown())).min(1) }) });

// The metrics each query group answers, so a group that cannot be read lists exactly its own.
const groupMetrics: Record<keyof typeof groups, string[]> = {
  workers: ["workers_requests"],
  d1Rows: ["d1_rows_read", "d1_rows_written"],
  d1Storage: ["d1_storage", "d1_database_size"],
  r2Storage: ["r2_storage"],
  r2Ops: ["r2_class_a", "r2_class_b"],
};
const resendMetrics = ["resend_daily", "resend_monthly"];
// A metric that is read once for every database: its readings are kept under "<metric>:<database ID>".
const perDatabase = "d1_database_size";

type Row = { sum?: Record<string, number>; max?: Record<string, number>; dimensions: Record<string, string> };

/** What was used of one metric, and which app used how much. A key that is no app's is "other". */
type Reading = { used: number; byApp: Map<string, number> };

const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const timeOf = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function add(map: Map<string, number>, key: string, value: number): void {
  map.set(key, (map.get(key) ?? 0) + value);
}

function reading(byApp: Map<string, number>): Reading {
  return { used: [...byApp.values()].reduce((sum, value) => sum + value, 0), byApp };
}

/** The period a metric is warned for: its day, its month, and for a level that stays, the month it was seen in. */
function periodOf(limit: FreeLimit, now: number): string {
  return limit.period === "day" ? dateOf(now - dayMs) : dateOf(now).slice(0, 7);
}

function show(value: number, limit: FreeLimit): string {
  return (value / limit.divisor).toLocaleString("en-US", { maximumFractionDigits: limit.divisor > 1 ? 1 : 0 });
}

export async function checkUsage(deps: UsageDeps): Promise<void> {
  const now = deps.now();
  const today = dateOf(now);

  if (new Date(now).getUTCHours() < startHour || deps.watch.warned(gateMetric, today, 0)) {
    return;
  }

  const repositories = new Map(deps.repositories.list().map((repository) => [repository.id, repository]));
  const apps = deps.production.watchable().flatMap((app) => {
    const repository = repositories.get(app.repositoryId);

    return repository
      ? [
          {
            name: repository.name.slice(0, nameMax),
            slug: slugOf(repository.name),
            databaseId: deps.production.production(app.repositoryId).databaseId,
          },
        ]
      : [];
  });

  // Nothing is in production, so there is nothing to warn about.
  if (apps.length === 0) {
    return;
  }

  // Which app a Worker, a bucket or a database belongs to, by the template's own names.
  const owners = new Map<string, string>();

  for (const app of apps) {
    for (const stage of ["api-production", "web-production", "api-staging", "web-staging"]) {
      owners.set(workerName(app.slug, stage), app.name);
    }

    owners.set(`${app.slug}-production-files`, app.name);
    owners.set(`${app.slug}-staging-files`, app.name);

    if (app.databaseId) {
      owners.set(app.databaseId, app.name);
    }
  }

  const ownerOf = (name: string) => owners.get(name) ?? "other";
  const readings = new Map<string, Reading>();
  const unreadable = new Set<string>();
  const databaseSizes = new Map<string, number>();
  const extraUnreadable: string[] = [];

  const markUnreadable = (metrics: readonly string[]) => {
    for (const metric of metrics) {
      unreadable.add(metric);
      readings.delete(metric);

      if (metric === perDatabase) {
        databaseSizes.clear();
      }
    }
  };

  // Folds the rows of one dataset into its metrics: per app, and for storage the highest day counts once.
  function fold(name: keyof typeof groups, rows: Row[]): void {
    const maps = new Map<string, Map<string, number>>(groupMetrics[name].map((metric) => [metric, new Map()]));
    const into = (metric: string) => maps.get(metric) as Map<string, number>;
    const peaks = new Map<string, number>();
    const unknownActions = new Set<string>();

    for (const row of rows) {
      const d = row.dimensions;

      if (name === "workers") {
        add(into("workers_requests"), ownerOf(d.scriptName as string), row.sum?.requests ?? 0);
      } else if (name === "d1Rows") {
        add(into("d1_rows_read"), ownerOf(d.databaseId as string), row.sum?.rowsRead ?? 0);
        add(into("d1_rows_written"), ownerOf(d.databaseId as string), row.sum?.rowsWritten ?? 0);
      } else if (name === "d1Storage" || name === "r2Storage") {
        const key = (name === "d1Storage" ? d.databaseId : d.bucketName) as string;
        const value = (name === "d1Storage" ? row.max?.databaseSizeBytes : row.max?.payloadSize) ?? 0;

        peaks.set(key, Math.max(peaks.get(key) ?? 0, value));
      } else if (r2ClassA.has(d.actionType as string)) {
        add(into("r2_class_a"), ownerOf(d.bucketName as string), row.sum?.requests ?? 0);
      } else if (r2ClassB.has(d.actionType as string)) {
        add(into("r2_class_b"), ownerOf(d.bucketName as string), row.sum?.requests ?? 0);
      } else if (!r2FreeOperations.has(d.actionType as string)) {
        unknownActions.add(d.actionType as string);
      }
    }

    for (const [key, value] of peaks) {
      add(into(groupMetrics[name][0] as string), ownerOf(key), value);

      // Each database also has its own 500 MB limit, so its size is kept under its own ID.
      if (name === "d1Storage") {
        databaseSizes.set(key, value);
      }
    }

    // The check runs once a day, so this is logged once a day.
    if (unknownActions.size > 0) {
      console.error(`[usage] R2 operations not counted, unknown to the price table: ${[...unknownActions].join(", ")}`);
    }

    for (const [metric, map] of maps) {
      // The per-database metric has no total of its own: it is built from databaseSizes below.
      if (metric !== perDatabase) {
        readings.set(metric, reading(map));
      }
    }
  }

  async function readCloudflare(cloudflare: NonNullable<UsageDeps["cloudflare"]>): Promise<void> {
    const dayStart = Math.floor(now / dayMs) * dayMs - dayMs;
    const month = new Date(now);
    const monthStart = Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1);
    const variables: Record<string, unknown> = {
      accountTag: "",
      day: dateOf(dayStart),
      today,
      dayStart: timeOf(dayStart),
      dayEnd: timeOf(dayStart + dayMs),
      monthStart: timeOf(monthStart),
      now: timeOf(now),
    };
    let account: string;

    try {
      account = await cloudflare.account();
    } catch (error) {
      console.error(`[usage] Cloudflare usage could not be read: ${cause(error)}`);
      markUnreadable([...Object.values(groupMetrics).flat(), ...resendMetrics]);

      return;
    }

    variables.accountTag = account;
    // A 429 ends today's Cloudflare questions: asking on would only be refused again.
    let stopped = false;
    const refused = (error: unknown) => {
      stopped = error instanceof CloudflareReadError && error.retryAfter !== undefined;
    };

    for (const name of Object.keys(groupQueries) as (keyof typeof groupQueries)[]) {
      if (stopped) {
        markUnreadable(groupMetrics[name]);

        continue;
      }

      const { query, vars } = groupQueries[name];

      try {
        const answer = accountsData.safeParse(
          await cloudflare.graphql(query, {
            accountTag: account,
            ...Object.fromEntries(vars.map((v) => [v, variables[v]])),
          }),
        );
        const parsed = groups[name].safeParse(
          answer.success ? (answer.data.viewer.accounts[0] as Record<string, unknown>)[name] : undefined,
        );

        if (!parsed.success) {
          markUnreadable(groupMetrics[name]);

          continue;
        }

        fold(name, parsed.data as Row[]);
      } catch (error) {
        console.error(`[usage] ${name} could not be read: ${cause(error)}`);
        markUnreadable(groupMetrics[name]);
        refused(error);
      }
    }

    if (stopped) {
      markUnreadable(resendMetrics);

      return;
    }

    // Resend: the newest quota line of each app's API. Only yesterday (00:00 to 00:00 UTC) is asked for, because a busy
    // app's lines could fill a wider answer and push yesterday's out. Yesterday's last daily count is the day's total,
    // and its monthly count is the running total, so a month count from an earlier month is not used. When yesterday
    // has no line at all, the last 7 days are asked for, for the monthly count only.
    try {
      const scripts = apps.map((app) => workerName(app.slug, "api-production"));
      const names = new Map(apps.map((app) => [workerName(app.slug, "api-production"), app.name]));
      const daily = new Map<string, number>();
      const monthly = new Map<string, number>();
      const dayEnd = dayStart + dayMs;
      const within = (lines: QuotaLine[], from: number, to: number) =>
        // Newest first, so the first line with a value is the newest one that has it.
        lines.filter((line) => line.timestamp >= from && line.timestamp < to).sort((a, b) => b.timestamp - a.timestamp);
      const yesterday = within(
        await cloudflare.quotaLines(account, { scripts, from: dayStart, to: dayEnd }),
        dayStart,
        dayEnd,
      );
      const wider = yesterday.length
        ? []
        : within(
            await cloudflare.quotaLines(account, { scripts, from: now - quotaLookBackMs, to: now }),
            now - quotaLookBackMs,
            now,
          );

      for (const line of yesterday) {
        const app = names.get(line.script);

        if (app && line.daily !== null && !daily.has(app)) {
          daily.set(app, line.daily);
        }
      }

      for (const line of [...yesterday, ...wider]) {
        const app = names.get(line.script);

        if (app && line.monthly !== null && line.timestamp >= monthStart && !monthly.has(app)) {
          monthly.set(app, line.monthly);
        }
      }

      // Apps may share one Resend account or not, so the biggest count is taken instead of their sum.
      for (const [metric, map] of [
        ["resend_daily", daily],
        ["resend_monthly", monthly],
      ] as const) {
        if (map.size > 0) {
          readings.set(metric, { used: Math.max(...map.values()), byApp: map });
        }
      }
    } catch (error) {
      console.error(`[usage] Resend quota could not be read: ${cause(error)}`);
      markUnreadable(resendMetrics);
    }
  }

  // Without a Cloudflare read token nothing is read or posted: the checklist already says so, as it does for Expo.
  if (deps.cloudflare) {
    await readCloudflare(deps.cloudflare);
  }

  // Without an Expo token the checklist already says so; only a token that fails is listed here.
  if (deps.expo) {
    try {
      const usage = await deps.expo.usage();

      for (const [metric, value] of [
        ["expo_updates_mau", usage.updatesMau],
        ["expo_builds", usage.builds],
      ] as const) {
        if (typeof value === "number") {
          // Expo counts the whole account, so no app is named.
          readings.set(metric, { used: value, byApp: new Map() });
        } else {
          unreadable.add(metric);
        }
      }
    } catch (error) {
      console.error(`[usage] Expo usage could not be read: ${cause(error)}`);
      extraUnreadable.push("Expo usage");
    }
  }

  const warnings: UsageWarning[] = [];
  const toRecord: { metric: string; period: string; level: number }[] = [];

  // Every metric to judge: the per-database one once for each database, with the app named in its words.
  const candidates = freeLimits.flatMap((limit) => {
    if (limit.metric !== perDatabase) {
      const found = readings.get(limit.metric);

      return found && !unreadable.has(limit.metric) ? [{ limit, key: limit.metric, words: limit.words, found }] : [];
    }

    return unreadable.has(perDatabase)
      ? []
      : [...databaseSizes].map(([databaseId, size]) => ({
          limit,
          key: `${perDatabase}:${databaseId}`,
          words: `${limit.words} of ${ownerOf(databaseId)}`,
          found: { used: size, byApp: new Map<string, number>() } as Reading,
        }));
  });

  for (const { limit, key, words, found } of candidates) {
    const levels = limit.bills ? [50, 70, 90] : [70, 90];
    const reached = levels.filter((level) => found.used * 100 >= level * limit.limit).at(-1);
    const period = periodOf(limit, now);

    // Warn at the highest level reached, unless that level or a higher one was already told for this period.
    if (reached === undefined || levels.some((level) => level >= reached && deps.watch.warned(key, period, level))) {
      continue;
    }

    const ranked = [...found.byApp].filter(([, value]) => value > 0);

    ranked.sort((a, b) => b[1] - a[1] || (a[0] === "other" ? 1 : 0) - (b[0] === "other" ? 1 : 0));

    warnings.push({
      words,
      percent: Math.floor((found.used * 100) / limit.limit),
      used: show(found.used, limit),
      limit: `${show(limit.limit, limit)} ${limit.unit}`,
      per: limit.period === "day" ? "a day" : limit.period === "month" ? "a month" : "",
      top: ranked.slice(0, topApps).map(([name, value]) => ({ name, share: Math.round((value / found.used) * 100) })),
      atLimit: limit.atLimit,
      upgrade: limit.upgrade,
      checked: limit.checked,
      link: limit.link,
      bills: limit.bills,
    });
    toRecord.push({ metric: key, period, level: reached });
  }

  const missing = [
    ...freeLimits.filter((limit) => unreadable.has(limit.metric)).map((limit) => limit.words),
    ...extraUnreadable,
  ];

  if (warnings.length === 0 && missing.length === 0) {
    deps.watch.recordWarning(gateMetric, today, 0, now);

    return;
  }

  try {
    await deps.announce(usageMessage(warnings, missing));
  } catch (error) {
    console.error(`[usage] could not tell Slack about usage: ${cause(error)}`);

    // Slack may be down for a while: the next minute asks again, up to three tries a day, then the day is let go.
    const tries = [1, 2].find((n) => !deps.watch.warned(tryMetric, today, n)) ?? 3;

    deps.watch.recordWarning(tryMetric, today, tries, now);

    if (tries >= 3) {
      deps.watch.recordWarning(gateMetric, today, 0, now);
    }

    return;
  }

  deps.watch.recordWarning(gateMetric, today, 0, now);

  for (const one of toRecord) {
    deps.watch.recordWarning(one.metric, one.period, one.level, now);
  }
}
