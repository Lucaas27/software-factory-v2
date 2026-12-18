import { z } from "zod";
import type { QuotaLine } from "../releases/cloudflare-read.ts";
import { type FreeLimit, freeLimits, r2ClassA, r2ClassB } from "../releases/free-limits.ts";
import { type UsageWarning, usageMessage } from "../slack/messages.ts";
import type { AppProductionStore } from "../storage/app-production.ts";
import type { ProductionWatchStore } from "../storage/production-watch.ts";
import { slugOf } from "./app-template.ts";
import { workerName } from "./production-errors.ts";
import { cause } from "./release-watch.ts";

// Once a day, after 01:00 UTC so that yesterday's analytics are complete, the factory reads how much of each free limit
// the Cloudflare account, Resend and Expo have used, and tells Slack about every metric that reached 70% or 90% (50% for
// R2, which bills instead of refusing). It only suggests an upgrade. Which day ran and which warnings were given are in
// the database, so a restart repeats nothing. One Cloudflare GraphQL query and one telemetry query a day.

const dayMs = 24 * 60 * 60_000;
const startHour = 1;
const quotaLookBackMs = 7 * dayMs;
const topApps = 3;
const nameMax = 60;
// The day gate is a row in the warnings table that no real metric uses.
const gateMetric = "usage_check";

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

const query = `query Usage($accountTag: string!, $day: Date!, $today: Date!, $dayStart: Time!, $dayEnd: Time!, $monthStart: Time!, $now: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workers: workersInvocationsAdaptive(limit: 10000, filter: { datetime_geq: $dayStart, datetime_lt: $dayEnd }) {
        sum { requests }
        dimensions { scriptName }
      }
      d1Rows: d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $day, date_leq: $day }) {
        sum { rowsRead rowsWritten }
        dimensions { databaseId }
      }
      d1Storage: d1StorageAdaptiveGroups(limit: 10000, filter: { date_geq: $day, date_leq: $today }) {
        max { databaseSizeBytes }
        dimensions { databaseId }
      }
      r2Storage: r2StorageAdaptiveGroups(limit: 10000, filter: { datetime_geq: $dayStart, datetime_leq: $now }) {
        max { payloadSize }
        dimensions { bucketName }
      }
      r2Ops: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $monthStart, datetime_leq: $now }) {
        sum { requests }
        dimensions { actionType bucketName }
      }
    }
  }
}`;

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
  d1Storage: ["d1_storage"],
  r2Storage: ["r2_storage"],
  r2Ops: ["r2_class_a", "r2_class_b"],
};
const resendMetrics = ["resend_daily", "resend_monthly"];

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
  if (limit.metric === "resend_daily") {
    return dateOf(now);
  }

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

  // The day is spent as soon as the reads start: a refusal is told once, not asked again every minute.
  deps.watch.recordWarning(gateMetric, today, 0, now);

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
  const extraUnreadable: string[] = [];

  async function readCloudflare(cloudflare: NonNullable<UsageDeps["cloudflare"]>): Promise<void> {
    const dayStart = Math.floor(now / dayMs) * dayMs - dayMs;
    const month = new Date(now);
    const monthStart = Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1);
    const account = await cloudflare.account();
    const data = accountsData.safeParse(
      await cloudflare.graphql(query, {
        accountTag: account,
        day: dateOf(dayStart),
        today,
        dayStart: timeOf(dayStart),
        dayEnd: timeOf(dayStart + dayMs),
        monthStart: timeOf(monthStart),
        now: timeOf(now),
      }),
    );
    const found = data.success ? (data.data.viewer.accounts[0] as Record<string, unknown>) : {};

    for (const [name, schema] of Object.entries(groups) as [keyof typeof groups, z.ZodType][]) {
      const parsed = schema.safeParse(found[name]);

      if (!parsed.success) {
        for (const metric of groupMetrics[name]) {
          unreadable.add(metric);
        }

        continue;
      }

      const maps = new Map<string, Map<string, number>>();
      const into = (metric: string) => {
        const map = maps.get(metric) ?? new Map<string, number>();
        maps.set(metric, map);

        return map;
      };
      // A storage level is a peak: the highest of the days asked for, not their sum.
      const peak = (metric: string, key: string, value: number) => {
        const map = into(metric);
        map.set(key, Math.max(map.get(key) ?? 0, value));
      };

      for (const row of parsed.data as Row[]) {
        const d = row.dimensions;

        if (name === "workers") {
          add(into("workers_requests"), ownerOf(d.scriptName as string), row.sum?.requests ?? 0);
        } else if (name === "d1Rows") {
          add(into("d1_rows_read"), ownerOf(d.databaseId as string), row.sum?.rowsRead ?? 0);
          add(into("d1_rows_written"), ownerOf(d.databaseId as string), row.sum?.rowsWritten ?? 0);
        } else if (name === "d1Storage") {
          peak("d1_storage", d.databaseId as string, row.max?.databaseSizeBytes ?? 0);
        } else if (name === "r2Storage") {
          peak("r2_storage", d.bucketName as string, row.max?.payloadSize ?? 0);
        } else if (r2ClassA.has(d.actionType as string)) {
          add(into("r2_class_a"), ownerOf(d.bucketName as string), row.sum?.requests ?? 0);
        } else if (r2ClassB.has(d.actionType as string)) {
          add(into("r2_class_b"), ownerOf(d.bucketName as string), row.sum?.requests ?? 0);
        }
      }

      for (const metric of groupMetrics[name]) {
        const map = maps.get(metric) ?? new Map<string, number>();

        // Storage was kept per database or bucket so the highest day counts once; it is told by owner now.
        if (name === "d1Storage" || name === "r2Storage") {
          const byOwner = new Map<string, number>();

          for (const [key, value] of map) {
            add(byOwner, ownerOf(key), value);
          }

          readings.set(metric, reading(byOwner));
        } else {
          readings.set(metric, reading(map));
        }
      }
    }

    // Resend: the newest quota line of each app's API, ignoring a count from an earlier day or month.
    try {
      const lines = await cloudflare.quotaLines(account, {
        scripts: apps.map((app) => workerName(app.slug, "api-production")),
        from: now - quotaLookBackMs,
        to: now,
      });
      const names = new Map(apps.map((app) => [workerName(app.slug, "api-production"), app.name]));
      const dayFrom = Math.floor(now / dayMs) * dayMs;
      const daily = new Map<string, number>();
      const monthly = new Map<string, number>();

      // Newest first, so the first line with a value is the newest one that has it.
      for (const line of [...lines].sort((a, b) => b.timestamp - a.timestamp)) {
        const app = names.get(line.script);

        if (!app) {
          continue;
        }

        if (line.daily !== null && line.timestamp >= dayFrom && !daily.has(app)) {
          daily.set(app, line.daily);
        }

        if (line.monthly !== null && line.timestamp >= monthStart && !monthly.has(app)) {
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
    } catch {
      for (const metric of resendMetrics) {
        unreadable.add(metric);
      }
    }
  }

  if (deps.cloudflare) {
    try {
      await readCloudflare(deps.cloudflare);
    } catch (error) {
      console.error(`[usage] Cloudflare usage could not be read: ${cause(error)}`);

      for (const metric of [...Object.values(groupMetrics).flat(), ...resendMetrics]) {
        unreadable.add(metric);
        readings.delete(metric);
      }
    }
  } else {
    for (const metric of [...Object.values(groupMetrics).flat(), ...resendMetrics]) {
      unreadable.add(metric);
    }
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
          readings.set(metric, reading(new Map([["other", value]])));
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

  for (const limit of freeLimits) {
    const found = readings.get(limit.metric);

    if (!found || unreadable.has(limit.metric)) {
      continue;
    }

    const percent = (found.used / limit.limit) * 100;
    const levels = limit.bills ? [50, 70, 90] : [70, 90];
    const reached = levels.filter((level) => percent >= level).at(-1);
    const period = periodOf(limit, now);

    // Warn at the highest level reached, unless that level or a higher one was already told for this period.
    if (
      reached === undefined ||
      levels.some((level) => level >= reached && deps.watch.warned(limit.metric, period, level))
    ) {
      continue;
    }

    const ranked = [...found.byApp].filter(([, value]) => value > 0);

    ranked.sort((a, b) => b[1] - a[1] || (a[0] === "other" ? 1 : 0) - (b[0] === "other" ? 1 : 0));

    warnings.push({
      words: limit.words,
      percent: Math.floor(percent),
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
    toRecord.push({ metric: limit.metric, period, level: reached });
  }

  const missing = [
    ...freeLimits.filter((limit) => unreadable.has(limit.metric)).map((limit) => limit.words),
    ...extraUnreadable,
  ];

  if (warnings.length === 0 && missing.length === 0) {
    return;
  }

  try {
    await deps.announce(usageMessage(warnings, missing));
  } catch (error) {
    // Nothing is recorded, so the next day's check tells what is still true then.
    console.error(`[usage] could not tell Slack about usage: ${cause(error)}`);

    return;
  }

  for (const one of toRecord) {
    deps.watch.recordWarning(one.metric, one.period, one.level, now);
  }
}
