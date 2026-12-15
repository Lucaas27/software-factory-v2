import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createLocalJWKSet, type JSONWebKeySet, jwtVerify } from "jose";
import { z } from "zod";
import { type AuthConfig, isAllowedVerifiedIdentity, parseAuthConfig, type VerifiedIdentity } from "./config.ts";

type Provider = "github" | "oidc";
type Fetch = typeof globalThis.fetch;

export interface VerifiedSessionStore {
  createForVerifiedIdentity(config: AuthConfig, identity: VerifiedIdentity): { token: string; expiresAt: number };
}

interface Transaction {
  provider: Provider;
  binding: string;
  verifier: string;
  nonce: string;
  expiresAt: number;
  metadata?: OidcMetadata;
}

interface OidcMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
/**
 * What a GitHub sign-in may give besides the token: a refresh token and when the token and the refresh token run out.
 * Only some sign-ins do. Without them the token never runs out.
 */
export type RepositoryTokenRenewal = {
  refreshToken: string;
  expiresInSeconds: number;
  refreshExpiresInSeconds?: number;
};
type KeepRepositoryToken = (accessToken: string, renewal?: RepositoryTokenRenewal) => void;

const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_USER = "https://api.github.com/user";
const TRANSACTION_LIFETIME = 10 * 60 * 1000;
const MAX_TRANSACTIONS = 1000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 5000;
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];
const randomValue = () => randomBytes(32).toString("base64url");
const opaqueValue = /^[A-Za-z0-9_-]{43}$/;

export class AuthenticationError extends Error {
  constructor() {
    super("Authentication failed");
    this.name = "AuthenticationError";
  }
}

function endpoint(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) {
    throw new AuthenticationError();
  }

  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) {
      throw new AuthenticationError();
    }
    return url.href;
  } catch {
    throw new AuthenticationError();
  }
}

async function requestJson(fetcher: Fetch, url: string, init: RequestInit = {}): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AuthenticationError());
    }, REQUEST_TIMEOUT_MS);
  });

  try {
    return await Promise.race([
      (async () => {
        const response = await fetcher(url, { ...init, redirect: "error", signal: controller.signal });
        if (!response.ok || !response.body) {
          throw new AuthenticationError();
        }

        const declaredLength = response.headers.get("content-length");
        if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_RESPONSE_BYTES)) {
          throw new AuthenticationError();
        }

        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          while (true) {
            const result = await reader.read();
            if (result.done) {
              break;
            }
            length += result.value.byteLength;
            if (length > MAX_RESPONSE_BYTES) {
              controller.abort();
              throw new AuthenticationError();
            }
            chunks.push(result.value);
          }
        } finally {
          reader.releaseLock();
        }

        return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      })(),
      timeout,
    ]);
  } catch {
    controller.abort();
    throw new AuthenticationError();
  } finally {
    clearTimeout(timer);
  }
}

const discoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  jwks_uri: z.string(),
  response_types_supported: z.array(z.string()).max(100),
  code_challenge_methods_supported: z.array(z.string()).max(100),
  token_endpoint_auth_methods_supported: z.array(z.string()).max(100).optional(),
});

async function discover(fetcher: Fetch, config: NonNullable<AuthConfig["oidc"]>): Promise<OidcMetadata> {
  const { issuer } = config;
  const discoveryUrl = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
  const result = discoverySchema.safeParse(await requestJson(fetcher, endpoint(discoveryUrl)));
  if (
    !result.success ||
    result.data.issuer !== issuer ||
    !result.data.response_types_supported.includes("code") ||
    !result.data.code_challenge_methods_supported.includes("S256") ||
    (result.data.token_endpoint_auth_methods_supported &&
      !result.data.token_endpoint_auth_methods_supported.includes("client_secret_basic"))
  ) {
    throw new AuthenticationError();
  }

  const allowedOrigins = new Set([
    new URL(issuer).origin,
    ...(config.additionalEndpointOrigins ?? []).map((origin) => new URL(origin).origin),
  ]);
  function trustedEndpoint(value: string): string {
    const url = endpoint(value);
    if (!allowedOrigins.has(new URL(url).origin)) {
      throw new AuthenticationError();
    }
    return url;
  }

  return {
    authorizationEndpoint: trustedEndpoint(result.data.authorization_endpoint),
    tokenEndpoint: trustedEndpoint(result.data.token_endpoint),
    jwksUri: trustedEndpoint(result.data.jwks_uri),
  };
}

/**
 * Keep browserBinding in a short-lived, Secure, HttpOnly, SameSite=Lax cookie scoped to the callback.
 * The callback must pass that cookie back to complete(), never a value from the callback query.
 * Instances hold pending logins in memory; route both legs to the same instance.
 */
export class AuthProviders {
  private readonly config: AuthConfig;
  private readonly sessions: VerifiedSessionStore;
  private readonly fetcher: Fetch;
  private readonly now: () => number;
  private readonly transactions = new Map<string, Transaction>();

  // Given when this server can use GitHub on the owner's behalf: signing in then asks for repository access.
  private readonly keepRepositoryToken: KeepRepositoryToken | undefined;

  constructor(
    config: AuthConfig,
    sessions: VerifiedSessionStore,
    fetcher: Fetch = fetch,
    now: () => number = Date.now,
    keepRepositoryToken?: KeepRepositoryToken,
  ) {
    this.keepRepositoryToken = keepRepositoryToken;
    this.config = parseAuthConfig(config);
    this.sessions = sessions;
    this.fetcher = fetcher;
    this.now = now;
  }

  callbackUrl(provider: Provider): string {
    return new URL(`/auth/callback/${provider}`, this.config.publicOrigin).href;
  }

  async start(provider: Provider): Promise<{ authorizationUrl: string; browserBinding: string }> {
    if ((provider !== "github" && provider !== "oidc") || !this.config[provider]) {
      throw new AuthenticationError();
    }

    const metadata = provider === "oidc" ? await discover(this.fetcher, this.config.oidc!) : undefined;
    const now = this.now();
    for (const [key, transaction] of this.transactions) {
      if (transaction.expiresAt <= now) {
        this.transactions.delete(key);
      }
    }
    if (this.transactions.size >= MAX_TRANSACTIONS) {
      throw new AuthenticationError();
    }

    const state = randomValue();
    const browserBinding = randomValue();
    const verifier = randomValue();
    const nonce = randomValue();
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const url = new URL(metadata?.authorizationEndpoint ?? GITHUB_AUTHORIZE);
    url.searchParams.set("client_id", this.config[provider]!.clientId);
    url.searchParams.set("redirect_uri", this.callbackUrl(provider));
    url.searchParams.set("response_type", "code");
    const githubScope = this.keepRepositoryToken ? "read:user repo workflow" : "read:user";
    url.searchParams.set("scope", provider === "oidc" ? "openid" : githubScope);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (provider === "oidc") {
      url.searchParams.set("nonce", nonce);
    }
    this.transactions.set(state, {
      provider,
      binding: browserBinding,
      verifier,
      nonce,
      expiresAt: now + TRANSACTION_LIFETIME,
      metadata,
    });

    return { authorizationUrl: url.href, browserBinding };
  }

  async complete(
    provider: Provider,
    input: { state: string; code: string; browserBinding: string },
  ): Promise<{ token: string; expiresAt: number }> {
    if (!input || typeof input.state !== "string" || !opaqueValue.test(input.state)) {
      throw new AuthenticationError();
    }
    const transaction = this.transactions.get(input.state);
    this.transactions.delete(input.state);
    if (
      !transaction ||
      transaction.provider !== provider ||
      transaction.expiresAt <= this.now() ||
      typeof input.browserBinding !== "string" ||
      !opaqueValue.test(input.browserBinding) ||
      !timingSafeEqual(Buffer.from(transaction.binding), Buffer.from(input.browserBinding)) ||
      typeof input.code !== "string" ||
      input.code.length < 1 ||
      input.code.length > 4096
    ) {
      throw new AuthenticationError();
    }

    let identity: VerifiedIdentity;
    let repositoryToken: string | undefined;
    let renewal: RepositoryTokenRenewal | undefined;
    try {
      if (provider === "github") {
        ({ identity, repositoryToken, renewal } = await this.githubIdentity(input.code, transaction));
      } else {
        identity = await this.oidcIdentity(input.code, transaction);
      }
    } catch {
      throw new AuthenticationError();
    }
    if (!isAllowedVerifiedIdentity(this.config, identity)) {
      throw new AuthenticationError();
    }
    // Only ever the allowed user's token.
    if (repositoryToken) {
      try {
        this.keepRepositoryToken?.(repositoryToken, renewal);
      } catch {
        console.error("The GitHub token from signing in could not be saved");
      }
    }
    return this.sessions.createForVerifiedIdentity(this.config, identity);
  }

  private async githubIdentity(
    code: string,
    transaction: Transaction,
  ): Promise<{ identity: VerifiedIdentity; repositoryToken?: string; renewal?: RepositoryTokenRenewal }> {
    const config = this.config.github!;
    const body = new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      redirect_uri: this.callbackUrl("github"),
      code_verifier: transaction.verifier,
    });
    const token = z
      .object({
        access_token: z.string().min(1).max(8192),
        scope: z.string().max(1024).optional(),
        refresh_token: z.string().min(1).max(8192).optional(),
        expires_in: z.number().positive().optional(),
        refresh_token_expires_in: z.number().positive().optional(),
      })
      .parse(
        await requestJson(this.fetcher, GITHUB_TOKEN, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
          body,
        }),
      );
    const user = z.object({ id: z.number().int().positive().safe() }).parse(
      await requestJson(this.fetcher, GITHUB_USER, {
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token.access_token}` },
      }),
    );
    const granted = token.scope?.split(/[\s,]+/).includes("repo");

    return {
      identity: { provider: "github", subject: String(user.id) },
      ...(granted ? { repositoryToken: token.access_token } : {}),
      ...(granted && token.refresh_token && token.expires_in
        ? {
            renewal: {
              refreshToken: token.refresh_token,
              expiresInSeconds: token.expires_in,
              ...(token.refresh_token_expires_in ? { refreshExpiresInSeconds: token.refresh_token_expires_in } : {}),
            },
          }
        : {}),
    };
  }

  private async oidcIdentity(code: string, transaction: Transaction): Promise<VerifiedIdentity> {
    const config = this.config.oidc!;
    const metadata = transaction.metadata!;
    const basicId = encodeURIComponent(config.clientId).replace(/%20/g, "+");
    const basicSecret = encodeURIComponent(config.clientSecret).replace(/%20/g, "+");
    const authorization = Buffer.from(`${basicId}:${basicSecret}`).toString("base64");
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.callbackUrl("oidc"),
      code_verifier: transaction.verifier,
    });
    const token = z.object({ id_token: z.string().min(1).max(16384) }).parse(
      await requestJson(this.fetcher, metadata.tokenEndpoint, {
        method: "POST",
        headers: {
          accept: "application/json",
          authorization: `Basic ${authorization}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
      }),
    );
    const jwks = z
      .object({ keys: z.array(z.record(z.string(), z.unknown())).min(1).max(100) })
      .parse(await requestJson(this.fetcher, metadata.jwksUri));
    const { payload } = await jwtVerify(token.id_token, createLocalJWKSet(jwks as JSONWebKeySet), {
      issuer: config.issuer,
      audience: config.clientId,
      algorithms: ALGORITHMS,
      requiredClaims: ["iss", "aud", "sub", "exp", "iat", "nonce"],
      maxTokenAge: "10m",
      clockTolerance: 30,
      currentDate: new Date(this.now()),
    });
    if (
      payload.nonce !== transaction.nonce ||
      typeof payload.sub !== "string" ||
      payload.sub.length < 1 ||
      payload.sub.length > 255 ||
      (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== config.clientId) ||
      (payload.azp !== undefined && payload.azp !== config.clientId)
    ) {
      throw new AuthenticationError();
    }
    return { provider: "oidc", issuer: config.issuer, subject: payload.sub };
  }
}
