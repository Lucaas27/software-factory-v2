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
  // Shared by every app the factory creates: copied to each new app repository, never shown to an agent.
  "cloudflare",
  "expo",
  "resend",
  "app_store_connect_key",
  "app_store_connect_key_id",
  "app_store_connect_issuer",
  // The name, phone and email Apple's reviewers may use, as JSON. Shared, so it is copied like the keys.
  "app_review_contact",
] as const;
export type TokenName = (typeof tokenNames)[number];
export const tokenName = z.enum(tokenNames);

/** Secrets every app needs. Only the first two must be set before an app is created; the rest are copied when set. */
export const sharedSecretNames = [
  "cloudflare",
  "expo",
  "resend",
  "app_store_connect_key",
  "app_store_connect_key_id",
  "app_store_connect_issuer",
  "app_review_contact",
] as const satisfies readonly TokenName[];
export const requiredSharedSecrets = ["cloudflare", "expo"] as const satisfies readonly TokenName[];
/** What a product with no phone app needs: the Expo token is only for the phone app. */
export const webOnlySharedSecrets = ["cloudflare"] as const satisfies readonly TokenName[];

/** Each shared secret under the name an app repository's workflows read it by. One list, for approval and the checklist. */
export const actionsSecretNames: Record<(typeof sharedSecretNames)[number], string> = {
  cloudflare: "CLOUDFLARE_API_TOKEN",
  expo: "EXPO_TOKEN",
  resend: "RESEND_API_KEY",
  app_store_connect_key: "APP_STORE_CONNECT_KEY",
  app_store_connect_key_id: "APP_STORE_CONNECT_KEY_ID",
  app_store_connect_issuer: "APP_STORE_CONNECT_ISSUER",
  app_review_contact: "APP_REVIEW_CONTACT",
};

const sharedSecretLabels: Record<(typeof sharedSecretNames)[number], string> = {
  cloudflare: "Cloudflare token",
  expo: "Expo token",
  resend: "Resend key",
  app_store_connect_key: "App Store Connect key",
  app_store_connect_key_id: "App Store Connect key ID",
  app_store_connect_issuer: "App Store Connect issuer ID",
  app_review_contact: "App Review contact",
};

/** Plain words for a shared secret, for messages. */
export function sharedSecretLabel(name: (typeof sharedSecretNames)[number]): string {
  return sharedSecretLabels[name];
}

export function isSharedSecret(name: TokenName): name is (typeof sharedSecretNames)[number] {
  return (sharedSecretNames as readonly string[]).includes(name);
}

/** The shared secrets in `needed` that are not set. */
export function missingSharedSecrets(
  tokens: Pick<TokenStore, "read">,
  needed: readonly TokenName[] = requiredSharedSecrets,
): TokenName[] {
  return needed.filter((name) => tokens.read(name) === undefined);
}
// The token from signing in with GitHub stands in for these when none is set for them.
const servedBySignIn: readonly TokenName[] = ["github_read", "github_publish"];

function tokenValueUpTo(max: number) {
  return z
    .string()
    .trim()
    .min(8)
    .max(max)
    .regex(/^[\x21-\x7e]+$/, "A token has no spaces");
}

export const tokenValue = tokenValueUpTo(1_024);
// The App Store Connect key is a whole .p8 file as base64, so it is longer than any token.
const longTokenValue = tokenValueUpTo(4_096);

// The review contact is a small JSON object with names and a phone number, so it may hold spaces.
const contactValue = z
  .string()
  .trim()
  .min(8)
  .max(1_024)
  .refine((value) => {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    } catch {
      return false;
    }
  }, "The review contact must be a JSON object");

// The review contact holds a name and phone number, so no part of its value is shown. Its last character is only a
// closing brace, which tells nothing, so it has no hint at all.
function hintOf(name: TokenName, token: string): string {
  return name === "app_review_contact" ? "" : token.slice(-4);
}

/** The rule for a value saved under this name. */
export function tokenValueFor(name: TokenName) {
  if (name === "app_review_contact") {
    return contactValue;
  }

  return name === "app_store_connect_key" ? longTokenValue : tokenValue;
}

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
        // The same rule as on saving: a contact saved when its hint was a brace shows none now. Other hints are 4 characters.
        hint: saved ? hintOf(name, saved.hint) : null,
        updatedAt: saved?.updated_at ?? null,
      };
    });
  }

  set(name: TokenName, value: string, now = Date.now()): TokenStatus {
    const key = this.options.secretKey;

    if (!key) {
      throw new TokenKeyMissingError();
    }

    const token = tokenValueFor(name).parse(value);
    this.db
      .prepare(`
      INSERT INTO stored_tokens (name, sealed, hint, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET sealed = excluded.sealed, hint = excluded.hint, updated_at = excluded.updated_at
    `)
      .run(name, seal(key, token, context(name)), hintOf(name, token), now);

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
