import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { open, seal } from "../secrets/crypto.ts";
import { openDatabase } from "./database.ts";

/**
 * Tokens a person enters in Settings, or that signing in with GitHub provides. They are the only source: the
 * environment is not read. Values are sealed with FACTORY_SECRET_KEY and never leave the server: the dashboard only
 * sees whether a token is set and its last four characters.
 */
const tokenNames = [
  "claude_oauth",
  "codex_api_key",
  "copilot_token",
  "github_account",
  "github_read",
  "github_publish",
  "bitbucket_publish",
  // The factory's own Slack app: the bot token sends messages, the app token opens the connection they come back on.
  "slack_bot",
  "slack_app",
] as const;
export type TokenName = (typeof tokenNames)[number];
export const tokenName = z.enum(tokenNames);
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
  // Where the token in use comes from.
  source: "settings" | "sign-in" | null;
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
  private readonly options: { secretKey?: Buffer };

  // No parameter properties: the local worker loads this file with Node's type stripping.
  constructor(path: string, options: { secretKey?: Buffer } = {}) {
    this.db = openDatabase(path);
    this.options = options;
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
      const source = saved
        ? "settings"
        : servedBySignIn.includes(name) && stored.has("github_account")
          ? "sign-in"
          : null;

      return {
        name,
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

  /** The token to use: the stored one, else the sign-in's. Server side only. */
  read(name: TokenName): string | undefined {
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
