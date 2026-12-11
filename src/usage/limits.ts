import { z } from "zod";

// How much of each agent's usage limit is used, and when it resets. Loaded by the worker, so keep it type-strip safe,
// and by the dashboard, so keep it browser-safe.

export const limitWindows = ["five_hour", "seven_day", "month"] as const;
export type LimitWindowName = (typeof limitWindows)[number];

const instant = z.number().int().positive().max(8_640_000_000_000_000);

export const limitWindow = z
  .object({
    window: z.enum(limitWindows),
    // Share of the window used, 0 to 1. Null when the agent only says that it is used up.
    used: z.number().min(0).max(100).nullable(),
    resetsAt: instant.nullable(),
  })
  .strict();

export const agentLimits = z
  .object({
    reached: z.boolean(),
    // When work can start again after the limit was reached. Null when the agent does not say.
    resetsAt: instant.nullable(),
    windows: z.array(limitWindow).max(limitWindows.length),
  })
  .strict();

export type LimitWindow = z.output<typeof limitWindow>;
export type AgentLimits = z.output<typeof agentLimits>;

/** A run that stopped because the agent's usage limit was reached. */
export class AgentLimitError extends Error {
  // No parameter properties: the worker loads this file with Node's type stripping.
  readonly limits: AgentLimits;

  constructor(limits: AgentLimits) {
    super("The agent's usage limit was reached");
    this.name = "AgentLimitError";
    this.limits = limits;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function jsonLines(text: string): Record<string, unknown>[] {
  return text.split(/\r?\n/).flatMap((line) => {
    try {
      const value = record(JSON.parse(line));
      return value ? [value] : [];
    } catch {
      return [];
    }
  });
}

const seconds = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value * 1_000) : null;

function claudeLimits(stdout: string): AgentLimits | undefined {
  const info = jsonLines(stdout)
    .filter((event) => event.type === "rate_limit_event")
    .map((event) => record(event.rate_limit_info))
    .filter((value) => value !== undefined)
    .at(-1);

  if (!info) {
    return undefined;
  }

  const unified = record(info.unifiedWindows) ?? {};
  const windows = (["five_hour", "seven_day"] as const).flatMap((window) => {
    const entry = record(unified[window]);

    return entry && typeof entry.utilization === "number"
      ? [{ window, used: Math.max(0, entry.utilization), resetsAt: seconds(entry.resetsAt) }]
      : [];
  });
  const reached = info.status === "rejected";

  return { reached, resetsAt: reached ? seconds(info.resetsAt) : null, windows };
}

const windowByMinutes: readonly [number, LimitWindowName][] = [
  [300, "five_hour"],
  [10_080, "seven_day"],
  [43_200, "month"],
];

/** The answer of Codex's `account/rateLimits/read`. Each window says how long it is. */
export function codexLimits(result: unknown): AgentLimits | undefined {
  const limits = record(record(result)?.rateLimits);

  if (!limits) {
    return undefined;
  }

  const windows = [limits.primary, limits.secondary].flatMap((value) => {
    const entry = record(value);
    const name = windowByMinutes.find(
      ([minutes]) => Math.abs(Number(entry?.windowDurationMins) - minutes) <= minutes / 10,
    );

    return entry && name && typeof entry.usedPercent === "number"
      ? [{ window: name[1], used: Math.max(0, entry.usedPercent / 100), resetsAt: seconds(entry.resetsAt) }]
      : [];
  });
  // Work can start again once every used-up window has reset.
  const full = windows.filter((window) => window.used >= 1);
  const resets = full.flatMap((window) => window.resetsAt ?? []);

  return { reached: full.length > 0, resetsAt: resets.length ? Math.max(...resets) : null, windows };
}

const reachedUnknown: AgentLimits = { reached: true, resetsAt: null, windows: [] };

/** What a run's output says about the agent's limits, if anything. */
export function parseLimits(
  provider: "claude" | "codex" | "copilot",
  stdout: string,
  stderr = "",
): AgentLimits | undefined {
  if (provider === "claude") {
    return claudeLimits(stdout);
  }

  if (provider === "codex") {
    // Only Codex's own error events count, never words an agent wrote.
    const reached = jsonLines(stdout).some((event) => {
      const message =
        event.type === "error"
          ? event.message
          : event.type === "turn.failed"
            ? record(event.error)?.message
            : undefined;

      return typeof message === "string" && message.includes("hit your usage limit");
    });

    return reached ? reachedUnknown : undefined;
  }

  // Copilot writes these to its error output and gives no reset time that can be read.
  return /run out of your included AI credits|hit your session rate limit|reached your weekly rate limit|quota_exceeded/i.test(
    stderr,
  )
    ? reachedUnknown
    : undefined;
}
