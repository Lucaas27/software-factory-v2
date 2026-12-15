import { z } from "zod";
import { open, seal } from "../secrets/crypto.ts";
import { openDatabase } from "../storage/database.ts";
import { TokenStore } from "../storage/tokens.ts";

/**
 * Some GitHub sign-ins give a token that runs out after hours, with a refresh token that gets a new one. Both are kept
 * (sealed), and the token is swapped before it runs out, so the person does not have to sign in again. A sign-in that
 * gives a token without an end needs none of this.
 */
const tokenEndpoint = "https://github.com/login/oauth/access_token";
const refreshContext = "github-refresh";
// A token with less than this left is swapped. The check runs every few minutes, so it is never close to late.
const renewBeforeMs = 30 * 60 * 1000;
const requestTimeoutMs = 15_000;

export type GithubGrant = {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds?: number;
  refreshExpiresInSeconds?: number;
};

export type RenewalResult = "none" | "fresh" | "renewed" | "sign-in-needed" | "failed";

const answer = z.object({
  access_token: z.string().min(1).max(8192).optional(),
  refresh_token: z.string().min(1).max(8192).optional(),
  expires_in: z.number().positive().optional(),
  refresh_token_expires_in: z.number().positive().optional(),
  error: z.string().max(200).optional(),
});

/** Reads GitHub's answer to a code or refresh request. An error in the answer, which comes with status 200, throws. */
export function parseGithubGrant(body: unknown): GithubGrant {
  const parsed = answer.parse(body);

  if (parsed.error) {
    throw new Error(parsed.error);
  }

  if (!parsed.access_token) {
    throw new Error("GitHub gave no token");
  }

  return {
    accessToken: parsed.access_token,
    ...(parsed.refresh_token ? { refreshToken: parsed.refresh_token } : {}),
    ...(parsed.expires_in ? { expiresInSeconds: parsed.expires_in } : {}),
    ...(parsed.refresh_token_expires_in ? { refreshExpiresInSeconds: parsed.refresh_token_expires_in } : {}),
  };
}

type Row = { sealed: string; access_expires_at: number; refresh_expires_at: number | null; updated_at: number };

export class GithubRenewal {
  private readonly db;
  private readonly tokens: TokenStore;
  private readonly options: {
    secretKey: Buffer;
    clientId?: string;
    clientSecret?: string;
    fetcher?: typeof fetch;
    now?: () => number;
  };
  private running: Promise<RenewalResult> | undefined;

  // No parameter properties: the local worker loads files like this one with Node's type stripping.
  constructor(
    path: string,
    options: {
      secretKey: Buffer;
      clientId?: string;
      clientSecret?: string;
      fetcher?: typeof fetch;
      now?: () => number;
    },
  ) {
    this.db = openDatabase(path);
    this.tokens = new TokenStore(path, { secretKey: options.secretKey });
    this.options = options;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private row(): Row | undefined {
    return this.db
      .prepare("SELECT sealed, access_expires_at, refresh_expires_at, updated_at FROM github_renewal WHERE id = 1")
      .get() as Row | undefined;
  }

  /** Saves a token from signing in or from a renewal, and what is needed to renew it. */
  keep(grant: GithubGrant): void {
    const now = this.now();

    this.tokens.set("github_account", grant.accessToken, now);

    if (!grant.refreshToken || !grant.expiresInSeconds) {
      this.db.prepare("DELETE FROM github_renewal WHERE id = 1").run();
      return;
    }

    this.db
      .prepare(`
        INSERT INTO github_renewal (id, sealed, access_expires_at, refresh_expires_at, updated_at)
        VALUES (1, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET sealed = excluded.sealed, access_expires_at = excluded.access_expires_at,
          refresh_expires_at = excluded.refresh_expires_at, updated_at = excluded.updated_at
      `)
      .run(
        seal(this.options.secretKey, grant.refreshToken, refreshContext),
        now + grant.expiresInSeconds * 1000,
        grant.refreshExpiresInSeconds ? now + grant.refreshExpiresInSeconds * 1000 : null,
        now,
      );
  }

  /** Swaps the saved token for a new one when it is close to running out. Safe to call often. */
  renewIfDue(): Promise<RenewalResult> {
    // One at a time: a refresh token works once, so a second request with it would be refused.
    this.running ??= this.renew().finally(() => {
      this.running = undefined;
    });

    return this.running;
  }

  private async renew(): Promise<RenewalResult> {
    const saved = this.row();

    if (!saved) {
      return "none";
    }

    const now = this.now();

    if (saved.access_expires_at - now > renewBeforeMs) {
      return "fresh";
    }

    if (saved.refresh_expires_at !== null && saved.refresh_expires_at <= now) {
      return this.signInNeeded(saved);
    }

    const { clientId, clientSecret } = this.options;

    if (!clientId || !clientSecret) {
      return "failed";
    }

    let grant: GithubGrant;
    try {
      const response = await (this.options.fetcher ?? fetch)(tokenEndpoint, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: "refresh_token",
          refresh_token: open(this.options.secretKey, saved.sealed, refreshContext),
        }),
        redirect: "error",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      const body: unknown = await response.json();

      try {
        grant = parseGithubGrant(body);
      } catch (error) {
        // GitHub says the refresh token is no good: only signing in again helps.
        if (error instanceof Error && /^(bad_refresh_token|invalid_grant)$/.test(error.message)) {
          return this.signInNeeded(saved);
        }
        throw error;
      }
    } catch {
      return "failed";
    }

    // A sign-in while this ran saved newer things; they win.
    if (this.row()?.updated_at !== saved.updated_at) {
      return "fresh";
    }

    this.keep(grant);
    return "renewed";
  }

  private signInNeeded(saved: Row): RenewalResult {
    if (this.row()?.updated_at === saved.updated_at) {
      this.db.prepare("DELETE FROM github_renewal WHERE id = 1").run();
      console.error("GitHub refused to renew the saved sign-in. Sign in again.");
    }

    return "sign-in-needed";
  }

  close(): void {
    this.tokens.close();
    this.db.close();
  }
}
