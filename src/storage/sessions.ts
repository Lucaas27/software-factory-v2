import { createHash, createHmac, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  type AuthConfig,
  isAllowedVerifiedIdentity,
  parseAuthConfig,
  type VerifiedIdentity,
  verifiedIdentity,
} from "../auth/config.ts";
import { openDatabase } from "./database.ts";

export const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;

const sessionRow = z.object({
  provider: z.enum(["github", "oidc"]),
  subject: z.string(),
  issuer: z.string().nullable(),
  expires_at: z.number().int(),
});

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function validToken(token: unknown): token is string {
  return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
}

export class SessionStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    this.db = openDatabase(path);
    this.now = now;
  }

  /** Call only after the provider's authentication response has been verified. */
  createForVerifiedIdentity(config: AuthConfig, input: unknown): { token: string; expiresAt: number } {
    const identity = verifiedIdentity.parse(input);
    const currentConfig = parseAuthConfig(config);

    if (!isAllowedVerifiedIdentity(currentConfig, identity)) {
      throw new Error("Identity is not allowed");
    }

    return this.transaction(() => {
      this.synchronizeConfiguration(currentConfig);

      const createdAt = this.now();
      const expiresAt = createdAt + SESSION_LIFETIME_MS;
      const token = randomBytes(32).toString("base64url");
      const issuer = identity.provider === "oidc" ? identity.issuer : null;

      this.db
        .prepare(`
        INSERT INTO auth_sessions (token_hash, provider, subject, issuer, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
        .run(tokenHash(token), identity.provider, identity.subject, issuer, createdAt, expiresAt);

      return { token, expiresAt };
    });
  }

  authenticate(config: AuthConfig, token: unknown): VerifiedIdentity | null {
    if (!validToken(token)) {
      return null;
    }

    const currentConfig = parseAuthConfig(config);

    return this.transaction(() => {
      this.synchronizeConfiguration(currentConfig);

      const stored = this.db
        .prepare(`
        SELECT provider, subject, issuer, expires_at FROM auth_sessions WHERE token_hash = ?
      `)
        .get(tokenHash(token));

      if (!stored) {
        return null;
      }

      const row = sessionRow.parse(stored);

      if (row.expires_at <= this.now()) {
        this.revoke(token);
        return null;
      }

      const identity = verifiedIdentity.parse(
        row.provider === "github"
          ? { provider: row.provider, subject: row.subject }
          : { provider: row.provider, issuer: row.issuer, subject: row.subject },
      );

      if (!isAllowedVerifiedIdentity(currentConfig, identity)) {
        this.revoke(token);
        return null;
      }

      return identity;
    });
  }

  revoke(token: unknown): boolean {
    if (!validToken(token)) {
      return false;
    }

    return this.db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash(token)).changes > 0;
  }

  revokeAll(): number {
    return Number(this.db.prepare("DELETE FROM auth_sessions").run().changes);
  }

  pruneExpired(): number {
    return Number(this.db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(this.now()).changes);
  }

  private synchronizeConfiguration(config: AuthConfig): void {
    const { sessionSecret, ...settings } = config;
    const fingerprint = createHmac("sha256", Buffer.from(sessionSecret, "base64url"))
      .update(JSON.stringify(settings))
      .digest("hex");
    const stored = this.db.prepare("SELECT fingerprint FROM auth_configuration WHERE id = 1").get();

    if (stored?.fingerprint !== fingerprint) {
      this.db.exec("DELETE FROM auth_sessions");
      this.db
        .prepare(`
        INSERT INTO auth_configuration (id, fingerprint) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET fingerprint = excluded.fingerprint
      `)
        .run(fingerprint);
    }
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const result = operation();
      this.db.exec("COMMIT");

      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
