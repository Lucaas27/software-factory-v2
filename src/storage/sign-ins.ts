import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { open, seal } from "../secrets/crypto.ts";
import { openDatabase } from "./database.ts";
import { SecretsNotConfiguredError } from "./jobs.ts";

// What browser sign-in keeps for a connection. Everything secret is sealed, each value to its own place.

const flowMs = 10 * 60_000;

const storedClient = z.object({
  issuer: z.string(),
  authorizationEndpoint: z.string(),
  tokenEndpoint: z.string(),
  resource: z.string(),
  scope: z.string().nullable(),
  clientId: z.string(),
  authMethod: z.enum(["none", "client_secret_basic", "client_secret_post"]),
  redirectUri: z.string(),
  issParameter: z.boolean(),
});

/** The factory as one service knows it, and where that service's sign-in is. */
export type Client = z.infer<typeof storedClient> & { clientSecret: string | null };

export type Tokens = { access: string; refresh: string | null; expiresAt: number };

export type SignIn = Tokens & { version: number; needed: boolean };

const flowRow = z.object({ id: z.string(), verifier: z.string(), client: z.string(), secret: z.string() });
const tokenRow = z.object({
  access: z.string(),
  refresh: z.string(),
  expiresAt: z.number(),
  version: z.number(),
  needed: z.number(),
});

// State and cookie are kept only as digests: reading the database gives nothing to replay.
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");

export class SignInStore {
  private readonly db: DatabaseSync;
  private readonly secretKey: Buffer | undefined;

  constructor(path: string, options: { secretKey?: Buffer } = {}) {
    this.db = openDatabase(path);
    this.secretKey = options.secretKey;
  }

  private key(): Buffer {
    if (!this.secretKey) {
      throw new SecretsNotConfiguredError();
    }

    return this.secretKey;
  }

  private sealed(value: string | null, id: string, field: string): string {
    return value ? seal(this.key(), value, `oauth:${id}:${field}`) : "";
  }

  private opened(value: string, id: string, field: string): string | null {
    return value ? open(this.key(), value, `oauth:${id}:${field}`) : null;
  }

  /** A registration is kept here until the person comes back: leaving and not finishing changes nothing. */
  startFlow(
    flow: { state: string; binding: string; connectionId: string; verifier: string; client: Client },
    now = Date.now(),
  ): void {
    const { clientSecret, ...client } = flow.client;
    this.db.prepare("DELETE FROM mcp_sign_ins WHERE expires_at < ?").run(now);
    this.db
      .prepare(`
      INSERT INTO mcp_sign_ins (state, binding, connection_id, sealed_verifier, client, sealed_secret, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
      .run(
        digest(flow.state),
        digest(flow.binding),
        flow.connectionId,
        this.sealed(flow.verifier, flow.connectionId, "verifier"),
        JSON.stringify(storedClient.parse(client)),
        this.sealed(clientSecret, flow.connectionId, "secret"),
        now + flowMs,
      );
  }

  /** A sign-in coming back: once only, and only to the browser that started it. */
  takeFlow(
    state: string,
    binding: string,
    now = Date.now(),
  ): { connectionId: string; verifier: string; client: Client } | null {
    const row = this.db
      .prepare(`
      DELETE FROM mcp_sign_ins WHERE state = ? AND binding = ? AND expires_at >= ?
      RETURNING connection_id AS id, sealed_verifier AS verifier, client, sealed_secret AS secret
    `)
      .get(digest(state), digest(binding), now);

    if (!row) {
      return null;
    }

    const { id, verifier, client, secret } = flowRow.parse(row);

    return {
      connectionId: id,
      verifier: this.opened(verifier, id, "verifier")!,
      client: this.toClient(id, client, secret),
    };
  }

  client(connectionId: string): Client | null {
    const row = this.db
      .prepare("SELECT client, sealed_secret AS secret FROM mcp_oauth WHERE connection_id = ?")
      .get(connectionId);

    if (!row) {
      return null;
    }

    const { client, secret } = z.object({ client: z.string(), secret: z.string() }).parse(row);

    return this.toClient(connectionId, client, secret);
  }

  private toClient(connectionId: string, client: string, secret: string): Client {
    return { ...storedClient.parse(JSON.parse(client)), clientSecret: this.opened(secret, connectionId, "secret") };
  }

  /**
   * Keeps a finished sign-in, replacing whatever the connection had, a pasted token too. The version only ever goes
   * up, so a renewal of an earlier sign-in that is still running cannot touch this one.
   */
  saveSignIn(connectionId: string, { clientSecret, ...client }: Client, tokens: Tokens): void {
    this.db
      .prepare(`
      INSERT INTO mcp_oauth
        (connection_id, client, sealed_secret, sealed_access, sealed_refresh, expires_at, version)
      VALUES (?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT (connection_id) DO UPDATE SET client = excluded.client, sealed_secret = excluded.sealed_secret,
        sealed_access = excluded.sealed_access, sealed_refresh = excluded.sealed_refresh,
        expires_at = excluded.expires_at, version = version + 1, needs_sign_in = 0, locked_until = 0
    `)
      .run(
        connectionId,
        JSON.stringify(storedClient.parse(client)),
        this.sealed(clientSecret, connectionId, "secret"),
        this.sealed(tokens.access, connectionId, "access"),
        this.sealed(tokens.refresh, connectionId, "refresh"),
        tokens.expiresAt,
      );
    this.db.prepare("UPDATE mcp_connections SET sealed_token = '', hint = '' WHERE id = ?").run(connectionId);
  }

  tokens(connectionId: string): SignIn | null {
    const row = this.db
      .prepare(`
      SELECT sealed_access AS access, sealed_refresh AS refresh, expires_at AS expiresAt, version,
        needs_sign_in AS needed
      FROM mcp_oauth WHERE connection_id = ? AND sealed_access <> ''
    `)
      .get(connectionId);

    if (!row) {
      return null;
    }

    const found = tokenRow.parse(row);

    return {
      access: this.opened(found.access, connectionId, "access")!,
      refresh: this.opened(found.refresh, connectionId, "refresh"),
      expiresAt: found.expiresAt,
      version: found.version,
      needed: found.needed === 1,
    };
  }

  /** Keeps renewed tokens, unless the person has signed in again since `version` was read. */
  renew(connectionId: string, version: number, tokens: Tokens): boolean {
    const renewed = this.db
      .prepare(`
      UPDATE mcp_oauth SET sealed_access = ?, sealed_refresh = ?, expires_at = ?, version = version + 1,
        needs_sign_in = 0, locked_until = 0
      WHERE connection_id = ? AND version = ?
    `)
      .run(
        this.sealed(tokens.access, connectionId, "access"),
        this.sealed(tokens.refresh, connectionId, "refresh"),
        tokens.expiresAt,
        connectionId,
        version,
      );

    return Number(renewed.changes) === 1;
  }

  /** Lets one process renew: a refresh token used twice can end the sign-in. */
  claimRefresh(connectionId: string, version: number, now: number, until: number): boolean {
    const claimed = this.db
      .prepare("UPDATE mcp_oauth SET locked_until = ? WHERE connection_id = ? AND version = ? AND locked_until <= ?")
      .run(until, connectionId, version, now);

    return Number(claimed.changes) === 1;
  }

  releaseRefresh(connectionId: string): void {
    this.db.prepare("UPDATE mcp_oauth SET locked_until = 0 WHERE connection_id = ?").run(connectionId);
  }

  /** Only if nobody has signed in or renewed since `version` was read. */
  needSignIn(connectionId: string, version: number): void {
    this.db
      .prepare("UPDATE mcp_oauth SET needs_sign_in = 1, locked_until = 0 WHERE connection_id = ? AND version = ?")
      .run(connectionId, version);
  }

  close(): void {
    this.db.close();
  }
}
