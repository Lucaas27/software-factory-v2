import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { type AgentLimits, agentLimits, type LimitWindow, limitWindow } from "../usage/limits.ts";
import { openDatabase } from "./database.ts";

// How long an agent waits before trying again when it does not say when its limit resets.
const retryMs = 30 * 60_000;

export type ProviderLimits = {
  provider: string;
  windows: LimitWindow[];
  // While set and in the future, no job for this agent is handed out.
  pausedUntil: number | null;
  updatedAt: number;
};

/**
 * Keeps what an agent last said about its limits. A report that the limit is reached pauses the agent until it resets;
 * only an authoritative reading (`clear`) lifts a pause early.
 */
export function recordLimits(db: DatabaseSync, provider: string, input: AgentLimits, now: number, clear = false): void {
  const limits = agentLimits.parse(input);
  const pausedUntil = limits.reached
    ? limits.resetsAt !== null && limits.resetsAt > now
      ? limits.resetsAt
      : now + retryMs
    : null;

  db.prepare(`
    INSERT INTO agent_limits (provider, windows, paused_until, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (provider) DO UPDATE SET
      windows = CASE WHEN excluded.windows = '[]' THEN windows ELSE excluded.windows END,
      paused_until = CASE WHEN excluded.paused_until IS NULL AND ? = 0 THEN paused_until ELSE excluded.paused_until END,
      updated_at = excluded.updated_at
  `).run(provider, JSON.stringify(limits.windows), pausedUntil, now, clear ? 1 : 0);
}

export function pausedProviders(db: DatabaseSync, now: number): Set<string> {
  return new Set(
    db
      .prepare("SELECT provider FROM agent_limits WHERE paused_until > ?")
      .all(now)
      .map((row) => z.object({ provider: z.string() }).parse(row).provider),
  );
}

export class LimitStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  // No parameter properties: the local worker loads this file with Node's type stripping.
  constructor(path: string, options: { now?: () => number } = {}) {
    this.db = openDatabase(path);
    this.now = options.now ?? Date.now;
  }

  record(provider: "claude" | "codex" | "copilot", limits: AgentLimits, options: { clear?: boolean } = {}): void {
    recordLimits(this.db, provider, limits, this.now(), options.clear);
  }

  list(): ProviderLimits[] {
    return this.db
      .prepare("SELECT provider, windows, paused_until, updated_at FROM agent_limits ORDER BY provider")
      .all()
      .map((value) => {
        const row = z
          .object({
            provider: z.string(),
            windows: z.string(),
            paused_until: z.number().nullable(),
            updated_at: z.number(),
          })
          .parse(value);

        return {
          provider: row.provider,
          windows: z.array(limitWindow).parse(JSON.parse(row.windows)),
          pausedUntil: row.paused_until !== null && row.paused_until > this.now() ? row.paused_until : null,
          updatedAt: row.updated_at,
        };
      });
  }

  close(): void {
    this.db.close();
  }
}
