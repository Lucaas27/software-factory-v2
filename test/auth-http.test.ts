import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthProviders } from "../src/auth/providers.ts";
import { readServerAuthConfig } from "../src/server/auth/config.ts";
import { AuthHttp } from "../src/server/auth/http.ts";
import { SessionStore } from "../src/storage/sessions.ts";

const config = parseAuthConfig({
  publicOrigin: "https://factory.example",
  sessionSecret: randomBytes(32).toString("base64url"),
  github: { clientId: "client", clientSecret: "secret", allowedUserId: "12345" },
});
const bindingCookie = "__Host-factory_github_binding";
const sessionCookie = "__Host-factory_session";

function request(path: string, method = "GET", headers: Record<string, string> = {}): Request {
  return new Request(`https://factory.example${path}`, { method, headers });
}

function setCookie(response: Response, name: string): string {
  const found = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  if (!found) {
    throw new Error(`Missing ${name} cookie`);
  }
  return found;
}

function cookiePair(setCookieValue: string): string {
  return setCookieValue.split(";")[0];
}

test("validates environment configuration without leaking secrets", () => {
  const env = {
    FACTORY_PUBLIC_ORIGIN: "https://factory.example",
    FACTORY_DATABASE_PATH: join(tmpdir(), "factory.sqlite"),
    FACTORY_SESSION_SECRET: config.sessionSecret,
    FACTORY_OIDC_ISSUER: "https://id.example",
    FACTORY_OIDC_CLIENT_ID: "client",
    FACTORY_OIDC_CLIENT_SECRET: "secret",
    FACTORY_OIDC_ALLOWED_SUBJECT: "owner",
    FACTORY_OIDC_ADDITIONAL_ENDPOINT_ORIGINS: '["https://keys.example"]',
  };
  expect(readServerAuthConfig(env).auth.oidc?.additionalEndpointOrigins).toEqual(["https://keys.example"]);
  expect(() => readServerAuthConfig({ ...env, FACTORY_DATABASE_PATH: ":memory:" })).toThrow();
  expect(() => readServerAuthConfig({ ...env, FACTORY_DATABASE_PATH: "factory.sqlite" })).toThrow();
  expect(() => readServerAuthConfig({ ...env, FACTORY_OIDC_ADDITIONAL_ENDPOINT_ORIGINS: "not-json" })).toThrow();
  expect(() => readServerAuthConfig({ ...env, FACTORY_OIDC_CLIENT_SECRET: undefined })).toThrow();
  expect(() => readServerAuthConfig({ ...env, FACTORY_OIDC_ADDITIONAL_ENDPOINT_ORIGINS: '["http://bad"]' })).toThrow();
});

test("login, callback, session authentication and logout enforce browser and session boundaries", async () => {
  let verifier = "";
  let calls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    calls++;
    if (String(input).endsWith("access_token")) {
      verifier = (init!.body as URLSearchParams).get("code_verifier")!;
      return Response.json({ access_token: "access-token" });
    }
    return Response.json({ id: 12345 });
  };
  const sessions = new SessionStore(":memory:");
  try {
    const http = new AuthHttp(config, new AuthProviders(config, sessions, fetcher), sessions);
    const invalidHeaders: Array<Record<string, string>> = [
      {},
      { origin: "https://evil.example" },
      {
        origin: "https://factory.example",
        "sec-fetch-site": "cross-site",
      },
    ];
    for (const headers of invalidHeaders) {
      expect((await http.login(request("/auth/login/github", "POST", headers), "github")).status).toBe(403);
    }
    expect(calls).toBe(0);
    expect((await http.login(request("/auth/login/unknown", "POST"), "unknown")).status).toBe(404);
    const start = await http.login(request("/auth/login/github", "POST", { origin: config.publicOrigin }), "github");
    expect(start.status).toBe(303);
    expect(start.headers.get("cache-control")).toBe("no-store");
    const binding = setCookie(start, bindingCookie);
    expect(binding).toMatch(/Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax/);
    const authorization = new URL(start.headers.get("location")!);
    const state = authorization.searchParams.get("state")!;
    const path = `/auth/callback/github?state=${state}&code=abc`;
    const missing = await http.callback(request(path), "github");
    expect(missing.status).toBe(400);
    expect(calls).toBe(0);
    const duplicate = await http.callback(
      request(`${path}&code=other`, "GET", {
        cookie: cookiePair(binding),
      }),
      "github",
    );
    expect(duplicate.status).toBe(400);
    expect(calls).toBe(0);
    const success = await http.callback(request(path, "GET", { cookie: cookiePair(binding) }), "github");
    expect(success.status).toBe(303);
    expect(success.headers.get("location")).toBe("https://factory.example/");
    expect(success.headers.get("referrer-policy")).toBe("no-referrer");
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
      authorization.searchParams.get("code_challenge"),
    );
    expect(setCookie(success, bindingCookie)).toContain("Max-Age=0");
    const session = setCookie(success, sessionCookie);
    expect(session).toMatch(/Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax/);
    // The browser keeps the cookie for the longest a session can last; the server ends idle ones sooner.
    expect(Number(/Max-Age=(\d+)/.exec(session ?? "")?.[1])).toBeGreaterThan(29 * 24 * 60 * 60);
    const authenticated = request("/", "GET", { cookie: cookiePair(session) });
    expect(http.authenticate(authenticated)).toEqual({ provider: "github", subject: "12345" });
    expect(
      http.authenticate(request("/", "GET", { cookie: `${cookiePair(session)}; ${cookiePair(session)}` })),
    ).toBeNull();
    expect((await http.callback(request(path, "GET", { cookie: cookiePair(binding) }), "github")).status).toBe(401);
    expect(
      http.logout(
        request("/auth/logout", "POST", {
          origin: "https://evil.example",
          cookie: cookiePair(session),
        }),
      ).status,
    ).toBe(403);
    expect(http.authenticate(authenticated)).not.toBeNull();
    const logout = http.logout(
      request("/auth/logout", "POST", {
        origin: config.publicOrigin,
        cookie: cookiePair(session),
      }),
    );
    expect(logout.status).toBe(303);
    expect(setCookie(logout, sessionCookie)).toContain("Max-Age=0");
    expect(http.authenticate(authenticated)).toBeNull();
  } finally {
    sessions.close();
  }
});

test("rejects forged binding and provider errors without issuing sessions", async () => {
  const sessions = new SessionStore(":memory:");
  try {
    const providers = new AuthProviders(config, sessions, async () => {
      throw new Error("should not exchange");
    });
    const http = new AuthHttp(config, providers, sessions);
    const start = await http.login(request("/auth/login/github", "POST", { origin: config.publicOrigin }), "github");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const forged = `${bindingCookie}=${randomBytes(32).toString("base64url")}`;
    const result = await http.callback(
      request(`/auth/callback/github?state=${state}&code=abc`, "GET", {
        cookie: forged,
      }),
      "github",
    );
    expect(result.status).toBe(401);
    expect(result.headers.getSetCookie().every((value) => !value.startsWith(`${sessionCookie}=`))).toBe(true);
    expect(result.headers.getSetCookie()).not.toContain("should not exchange");
  } finally {
    sessions.close();
  }
});

test("rate limits a process-wide login budget regardless of forwarded headers", async () => {
  let now = 1_800_000_000_000;
  const sessions = new SessionStore(":memory:", () => now);
  try {
    const http = new AuthHttp(config, new AuthProviders(config, sessions), sessions, () => now);
    for (let i = 0; i < 30; i++) {
      const result = await http.login(
        request("/auth/login/github", "POST", {
          origin: config.publicOrigin,
          "x-forwarded-for": `192.0.2.${i}`,
        }),
        "github",
      );
      expect(result.status).toBe(303);
    }
    const limited = await http.login(request("/auth/login/github", "POST", { origin: config.publicOrigin }), "github");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    now += 60_000;
    expect(
      (await http.login(request("/auth/login/github", "POST", { origin: config.publicOrigin }), "github")).status,
    ).toBe(303);
  } finally {
    sessions.close();
  }
});

test("caps concurrent provider work", async () => {
  const sessions = new SessionStore(":memory:");
  const resolvers: Array<() => void> = [];
  const pendingProvider = {
    start: async () => {
      await new Promise<void>((resolve) => resolvers.push(resolve));
      return { authorizationUrl: "https://github.com/", browserBinding: randomBytes(32).toString("base64url") };
    },
    complete: async () => ({ token: "", expiresAt: 0 }),
  };
  try {
    const http = new AuthHttp(config, pendingProvider, sessions);
    const req = () => request("/auth/login/github", "POST", { origin: config.publicOrigin });
    const ongoing = Array.from({ length: 4 }, () => http.login(req(), "github"));
    expect((await http.login(req(), "github")).status).toBe(429);
    resolvers.forEach((resolve) => resolve());
    expect((await Promise.all(ongoing)).every((result) => result.status === 303)).toBe(true);
  } finally {
    sessions.close();
  }
});
