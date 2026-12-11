import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { open, seal } from "../secrets/crypto.ts";
import { openDatabase } from "./database.ts";

/**
 * Tokens a person can enter in Settings instead of setting an environment variable. A variable, when set, still
 * wins. Values are sealed with FACTORY_SECRET_KEY and never leave the server: the dashboard only sees whether a
 * token is set and its last four characters.
 */
export const tokenNames = [
  "claude_oauth",
  "codex_api_key",
  "copilot_token",
  "github_account",
  "github_read",
  "github_publish",
  "bitbucket_publish",
] as const;
export type TokenName = (typeof tokenNames)[number];
export const tokenName = z.enum(tokenNames);
export const tokenVariables: Record<TokenName, string> = {
  // Made with `claude setup-token`. Passed to Claude only, as its login.
  claude_oauth: "CLAUDE_CODE_OAUTH_TOKEN",
  // Instead of signing in from the dashboard. Each is passed to its own agent only.
  codex_api_key: "CODEX_API_KEY",
  copilot_token: "COPILOT_GITHUB_TOKEN",
  github_account: "FACTORY_GITHUB_ACCOUNT_TOKEN",
  github_read: "FACTORY_GITHUB_READ_TOKEN",
  github_publish: "FACTORY_GITHUB_PUBLISH_TOKEN",
  bitbucket_publish: "FACTORY_BITBUCKET_PUBLISH_TOKEN",
};
// The token from signing in with GitHub stands in for these when none is set for them.
const servedBySignIn: readonly TokenName[] = ["github_read", "github_publish"];

export const tokenValue = z
  .string()
  .trim()
  .min(8)
  .max(1_024)
  .regex(/^[\x21-\x7e]+$/, "A token has no spaces");

export type TokenStatus = {
  name: TokenName;
  variable: string;
  // Where the token in use comes from: the environment wins over Settings.
  source: "environment" | "settings" | "sign-in" | null;
  // Last four characters of the stored token, to tell tokens apart. Never the whole value.
  hint: string | null;
  updatedAt: number | null;
};

export class TokenKeyMissingError extends Error {
  constructor() {
    super("FACTORY_SECRET_KEY is needed to store tokens");
    this.name = "TokenKeyMissingError";
  }
}

const row = z.object({ name: tokenName, sealed: z.string(), hint: z.string(), updated_at: z.number().int() });

function context(name: TokenName): string {
  return `stored-token:${name}`;
}

export class TokenStore {
  private readonly db: DatabaseSync;
  private readonly options: { secretKey?: Buffer; environment?: Record<string, string | undefined> };

  // No parameter properties: the local worker loads this file with Node's type stripping.
  constructor(path: string, options: { secretKey?: Buffer; environment?: Record<string, string | undefined> } = {}) {
    this.db = openDatabase(path);
    this.options = options;
  }

  private fromEnvironment(name: TokenName): string | undefined {
    const value = (this.options.environment ?? process.env)[tokenVariables[name]];

    return value && tokenValue.safeParse(value).success ? value.trim() : undefined;
  }

  list(): TokenStatus[] {
    const stored = new Map(
      this.db
        .prepare("SELECT name, sealed, hint, updated_at FROM stored_tokens")
        .all()
        .map((value) => row.parse(value))
        .map((value) => [value.name, value]),
    );

    return tokenNames.map((name) => {
      const saved = stored.get(name);
      const source = this.fromEnvironment(name)
        ? "environment"
        : saved
          ? "settings"
          : servedBySignIn.includes(name) && stored.has("github_account")
            ? "sign-in"
            : null;

      return {
        name,
        variable: tokenVariables[name],
        source,
        hint: saved?.hint ?? null,
        updatedAt: saved?.updated_at ?? null,
      };
    });
  }

  set(name: TokenName, value: string, now = Date.now()): TokenStatus {
    const key = this.options.secretKey;

    if (!key) {
      throw new TokenKeyMissingError();
    }

    const token = tokenValue.parse(value);
    this.db
      .prepare(`
      INSERT INTO stored_tokens (name, sealed, hint, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET sealed = excluded.sealed, hint = excluded.hint, updated_at = excluded.updated_at
    `)
      .run(name, seal(key, token, context(name)), token.slice(-4), now);

    // Signing in replaces any GitHub token saved by hand before; the app no longer shows those.
    if (name === "github_account") {
      this.db.prepare("DELETE FROM stored_tokens WHERE name IN ('github_read', 'github_publish')").run();
    }

    return this.list().find((status) => status.name === name)!;
  }

  remove(name: TokenName): TokenStatus {
    this.db.prepare("DELETE FROM stored_tokens WHERE name = ?").run(tokenName.parse(name));

    return this.list().find((status) => status.name === name)!;
  }

  /** The token to use: the environment's, else the stored one, else the sign-in's. Server side only. */
  read(name: TokenName): string | undefined {
    const fromEnvironment = this.fromEnvironment(name);

    if (fromEnvironment) {
      return fromEnvironment;
    }

    const key = this.options.secretKey;
    const value = this.db.prepare("SELECT name, sealed, hint, updated_at FROM stored_tokens WHERE name = ?").get(name);

    if (!key) {
      return undefined;
    }

    if (!value) {
      return servedBySignIn.includes(name) ? this.read("github_account") : undefined;
    }

    try {
      return open(key, row.parse(value).sealed, context(name));
    } catch {
      // Sealed with another key: treat it as not set rather than failing the caller.
      return undefined;
    }
  }

  close(): void {
    this.db.close();
  }
}
