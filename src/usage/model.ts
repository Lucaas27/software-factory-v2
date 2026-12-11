import { z } from "zod";

/** What one agent run used. Cost is only present when the agent's own CLI reports it. */
export type RunUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
};

export const maxTokensPerRun = 1_000_000_000;
const count = z.number().int().min(0).max(maxTokensPerRun);

export const usageInput = z.object({
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  costUsd: z.number().min(0).max(100_000).nullable(),
}).strict();

function whole(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), maxTokensPerRun)
    : 0;
}

function parseLines(stdout: string): unknown[] {
  const events: unknown[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }

    try {
      events.push(JSON.parse(line));
    } catch {
      // Not JSON: ignore the line.
    }
  }

  return events;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Reads the token counts out of a CLI's output. Returns undefined when it reports none. */
export function parseUsage(provider: "claude" | "codex" | "copilot", stdout: string): RunUsage | undefined {
  if (provider === "claude") {
    let result: Record<string, unknown> | undefined;

    try {
      result = record(JSON.parse(stdout));
    } catch {
      return undefined;
    }

    const usage = record(result?.usage);

    if (!result || !usage) {
      return undefined;
    }

    const cost = result.total_cost_usd;

    return {
      inputTokens: whole(usage.input_tokens),
      outputTokens: whole(usage.output_tokens),
      cacheReadTokens: whole(usage.cache_read_input_tokens),
      cacheWriteTokens: whole(usage.cache_creation_input_tokens),
      costUsd: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? Math.min(cost, 100_000) : null,
    };
  }

  if (provider === "codex") {
    let found = false;
    const total: RunUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null };

    for (const event of parseLines(stdout)) {
      const item = record(event);
      const usage = record(item?.usage);

      if (item?.type !== "turn.completed" || !usage) {
        continue;
      }

      found = true;
      const cached = whole(usage.cached_input_tokens);
      // Codex counts cached tokens inside input_tokens; keep them apart so a total does not count them twice.
      total.inputTokens += Math.max(0, whole(usage.input_tokens) - cached);
      total.cacheReadTokens += cached;
      total.outputTokens += whole(usage.output_tokens);
    }

    return found ? total : undefined;
  }

  return undefined;
}
