// A secret "kept by the factory" never reaches a job. The job gets a stand-in shaped like it, and the gateway's proxy
// puts the real value back on calls to the hosts named here.
import { z } from "zod";
import type { AgentProvider } from "../agents/runner.ts";

export type Protection = { hosts: string[]; inBody: boolean };

// A shorter value could turn up by chance in an answer, and replacing it there would spoil the answer.
export const minProtectedLength = 8;

/** A short prefix such as `sbp_`, which a stand-in keeps because some tools check it. */
export const standInPrefix = (value: string) => /^[A-Za-z]{1,10}[_-]/.exec(value)?.[0] ?? "";

/**
 * Whether a stand-in would differ enough to protect the value: only letters A to Z and digits are replaced, so there
 * must be enough of them after the prefix, and nothing from another alphabet.
 */
export function canBeKept(value: string): boolean {
  const rest = value.slice(standInPrefix(value).length);

  return /^[\t\n\r -~]+$/.test(value) && (rest.match(/[A-Za-z0-9]/g)?.length ?? 0) >= minProtectedLength;
}

export const cannotBeKept = `A secret kept by the factory needs at least ${minProtectedLength} letters or digits, in plain ASCII`;

/** Exact public names: no wildcard, address, port or path. */
export const protectedHosts = z
  .array(
    z
      .string()
      .trim()
      .toLowerCase()
      .max(253)
      .regex(
        /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/,
        "Use a site name such as api.example.com",
      ),
  )
  .min(1)
  .max(5);

// Where each agent's own model traffic goes. It does not pass the proxy, so a stand-in sent there stays a stand-in.
// A leading dot stands for the name and everything under it, as in NO_PROXY.
export const modelHosts: Record<AgentProvider, string[]> = {
  claude: [".anthropic.com", ".claude.ai", ".claude.com"],
  codex: [".openai.com", ".chatgpt.com"],
  copilot: [".githubcopilot.com", "api.github.com", "github.com"],
};

export function usesModelHost(provider: AgentProvider, hosts: readonly string[]): boolean {
  return hosts.some((host) =>
    modelHosts[provider].some((entry) =>
      entry.startsWith(".") ? host === entry.slice(1) || host.endsWith(entry) : host === entry,
    ),
  );
}

const suggested: Record<string, string> = {
  CLOUDFLARE_API_TOKEN: "api.cloudflare.com",
  SUPABASE_ACCESS_TOKEN: "api.supabase.com",
};

export function suggestedProtection(name: string): Protection | null {
  const host = Object.hasOwn(suggested, name) ? suggested[name] : undefined;

  return host ? { hosts: [host], inBody: false } : null;
}
