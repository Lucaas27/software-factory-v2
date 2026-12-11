import { type AgentLimits, codexLimits } from "../usage/limits.ts";
import { askCodex, type CodexOptions } from "./codex-app-server.ts";

/** Asks Codex how much of its usage limit is used. */
export async function readCodexLimits(options: CodexOptions): Promise<AgentLimits | undefined> {
  return codexLimits(await askCodex(options, "account/rateLimits/read"));
}
