import type { AuthConfig, VerifiedIdentity } from "../../auth/config.ts";
import { SESSION_MAX_MS } from "../../storage/sessions.ts";
import { isLocalRequest, type LocalIdentity, localIdentity, loopbackHost } from "./local.ts";

type Provider = "github" | "oidc";
interface Providers {
  start(provider: Provider): Promise<{ authorizationUrl: string; browserBinding: string }>;
  complete(
    provider: Provider,
    input: { state: string; code: string; browserBinding: string },
  ): Promise<{ token: string; expiresAt: number }>;
}
interface Sessions {
  authenticate(config: AuthConfig, token: unknown): VerifiedIdentity | null;
  revoke(token: unknown): boolean;
  pruneExpired(): number;
}

const SESSION_COOKIE = "__Host-factory_session";
const BINDING_COOKIE = {
  github: "__Host-factory_github_binding",
  oidc: "__Host-factory_oidc_binding",
} as const;
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const WINDOW_MS = 60_000;
const WINDOW_LIMIT = 30;
const MAX_IN_FLIGHT = 4;

function response(body: string | null, status: number, location?: string): Response {
  const headers = new Headers({
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  if (location) {
    headers.set("location", location);
  }
  return new Response(body, { status, headers });
}

function cookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header || header.length > 8192) {
    return null;
  }
  const matches = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));
  if (matches.length !== 1) {
    return null;
  }
  const value = matches[0].slice(name.length + 1);
  return OPAQUE.test(value) ? value : null;
}

function providerName(value: string): Provider | null {
  return value === "github" || value === "oidc" ? value : null;
}

/**
 * POST login/logout require an exact Origin. The cross-site GET callback instead requires a
 * one-time state and the independently issued HttpOnly binding cookie. No forwarded IP headers are trusted;
 * rate limiting is a bounded process-wide budget, so a busy or hostile client can deny other logins.
 */
export class AuthHttp {
  private readonly origin: string;
  private startWindow = { start: 0, count: 0 };
  private callbackWindow = { start: 0, count: 0 };
  private inFlight = 0;
  private lastPrune = 0;

  constructor(
    private readonly config: AuthConfig,
    private readonly providers: Providers,
    private readonly sessions: Sessions,
    private readonly now: () => number = Date.now,
  ) {
    this.origin = new URL(config.publicOrigin).origin;
  }

  hasTrustedOrigin(request: Request): boolean {
    const fetchSite = request.headers.get("sec-fetch-site");
    // In local mode the page is served over plain http on this machine, so the origin is the Host it was reached on.
    const origin =
      this.config.local && isLocalRequest(request.headers) ? `http://${loopbackHost(request.headers)}` : this.origin;
    return request.headers.get("origin") === origin && (!fetchSite || fetchSite === "same-origin");
  }

  private allow(kind: "start" | "callback"): boolean {
    const current = this.now();
    const window = kind === "start" ? this.startWindow : this.callbackWindow;
    if (current < window.start || current - window.start >= WINDOW_MS) {
      window.start = current;
      window.count = 0;
    }
    if (window.count >= WINDOW_LIMIT || this.inFlight >= MAX_IN_FLIGHT) {
      return false;
    }
    window.count++;
    return true;
  }

  private limited(): Response {
    const result = response("Too many requests", 429);
    result.headers.set("retry-after", "60");
    return result;
  }

  private prune(): void {
    const current = this.now();
    if (current < this.lastPrune || current - this.lastPrune >= 60 * 60 * 1000) {
      this.sessions.pruneExpired();
      this.lastPrune = current;
    }
  }

  async login(request: Request, providerValue: string): Promise<Response> {
    const provider = providerName(providerValue);
    if (!provider || !this.config[provider]) {
      return response("Not found", 404);
    }
    if (request.method !== "POST" || !this.hasTrustedOrigin(request)) {
      return response("Forbidden", 403);
    }
    if (!this.allow("start")) {
      return this.limited();
    }
    this.inFlight++;
    try {
      this.prune();
      const start = await this.providers.start(provider);
      const result = response(null, 303, start.authorizationUrl);
      result.headers.append("set-cookie", cookie(BINDING_COOKIE[provider], start.browserBinding, 600));
      return result;
    } catch {
      return response("Authentication unavailable", 503);
    } finally {
      this.inFlight--;
    }
  }

  async callback(request: Request, providerValue: string): Promise<Response> {
    const provider = providerName(providerValue);
    if (!provider || !this.config[provider]) {
      return response("Not found", 404);
    }
    if (request.method !== "GET" || request.url.length > 8192) {
      return response("Invalid authentication response", 400);
    }
    if (!this.allow("callback")) {
      return this.limited();
    }

    const clearBinding = (result: Response) => {
      result.headers.append("set-cookie", cookie(BINDING_COOKIE[provider], "", 0));
      return result;
    };
    const query = new URL(request.url).searchParams;
    const state = query.getAll("state");
    const code = query.getAll("code");
    const binding = readCookie(request, BINDING_COOKIE[provider]);
    if (
      state.length !== 1 ||
      code.length !== 1 ||
      query.has("error") ||
      !binding ||
      !OPAQUE.test(state[0]) ||
      !code[0] ||
      code[0].length > 4096
    ) {
      return clearBinding(response("Invalid authentication response", 400));
    }

    this.inFlight++;
    try {
      this.prune();
      const session = await this.providers.complete(provider, {
        state: state[0],
        code: code[0],
        browserBinding: binding,
      });
      if (!OPAQUE.test(session.token) || !Number.isFinite(session.expiresAt)) {
        throw new Error("Invalid session");
      }
      const maxAge = Math.min(SESSION_MAX_MS / 1000, Math.floor((session.expiresAt - this.now()) / 1000));
      if (maxAge <= 0) {
        this.sessions.revoke(session.token);
        throw new Error("Expired session");
      }
      const oldToken = readCookie(request, SESSION_COOKIE);
      if (oldToken && oldToken !== session.token) {
        this.sessions.revoke(oldToken);
      }
      const result = response(null, 303, new URL("/", this.origin).href);
      result.headers.append("set-cookie", cookie(SESSION_COOKIE, session.token, maxAge));
      return clearBinding(result);
    } catch {
      return clearBinding(response("Authentication failed", 401));
    } finally {
      this.inFlight--;
    }
  }

  logout(request: Request): Response {
    if (request.method !== "POST" || !this.hasTrustedOrigin(request)) {
      return response("Forbidden", 403);
    }
    try {
      const token = readCookie(request, SESSION_COOKIE);
      if (token) {
        this.sessions.revoke(token);
      }
      const result = response(null, 303, new URL("/", this.origin).href);
      result.headers.append("set-cookie", cookie(SESSION_COOKIE, "", 0));
      return result;
    } catch {
      return response("Authentication unavailable", 503);
    }
  }

  authenticate(request: Request): VerifiedIdentity | LocalIdentity | null {
    if (this.config.local && isLocalRequest(request.headers)) {
      return localIdentity;
    }

    this.prune();
    return this.sessions.authenticate(this.config, readCookie(request, SESSION_COOKIE));
  }
}
