import { createHash, randomBytes } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, test, vi } from "vitest";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthenticationError, AuthProviders } from "../src/auth/providers.ts";
import { SessionStore } from "../src/storage/sessions.ts";

const config = parseAuthConfig({
  publicOrigin: "https://factory.example",
  sessionSecret: randomBytes(32).toString("base64url"),
  github: { clientId: "github-id", clientSecret: "github-secret", allowedUserId: "12345" },
  oidc: {
    issuer: "https://id.example/realm",
    clientId: "oidc-id",
    clientSecret: "oidc-secret",
    allowedSubject: "owner",
  },
});
const metadata = {
  issuer: config.oidc!.issuer,
  authorization_endpoint: "https://id.example/authorize",
  token_endpoint: "https://id.example/token",
  jwks_uri: "https://id.example/keys",
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["client_secret_basic"],
};

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}

function callback(authorizationUrl: string, browserBinding: string) {
  return { state: new URL(authorizationUrl).searchParams.get("state")!, code: "authorization-code", browserBinding };
}

describe("provider authentication", () => {
  test("GitHub uses PKCE and a browser-bound single-use state before issuing an allowlisted session", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "https://github.com/login/oauth/access_token") {
        return json({ access_token: "access-token" });
      }
      if (url === "https://api.github.com/user") {
        return json({ id: 12345, login: "not-an-identity" });
      }
      throw new Error("unexpected request");
    };
    const sessions = new SessionStore(":memory:");
    try {
      const auth = new AuthProviders(config, sessions, fetcher);
      const start = await auth.start("github");
      const url = new URL(start.authorizationUrl);
      const input = callback(start.authorizationUrl, start.browserBinding);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("redirect_uri")).toBe("https://factory.example/auth/callback/github");
      const session = await auth.complete("github", input);
      expect(sessions.authenticate(config, session.token)).toEqual({ provider: "github", subject: "12345" });
      const form = calls[0].init!.body as URLSearchParams;
      expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(
        url.searchParams.get("code_challenge"),
      );
      expect(calls[0].init?.redirect).toBe("error");
      expect((calls[1].init?.headers as Record<string, string>).authorization).toBe("Bearer access-token");
      await expect(auth.complete("github", input)).rejects.toBeInstanceOf(AuthenticationError);
      expect(calls).toHaveLength(2);
    } finally {
      sessions.close();
    }
  });

  test("a GitHub sign-in passes on the refresh token and when the token runs out, and only with repository access", async () => {
    const answers = [
      {
        access_token: "gho_a",
        scope: "read:user,repo,workflow",
        refresh_token: "ghr_a",
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
      },
      { access_token: "gho_b", scope: "read:user,repo,workflow" },
      { access_token: "gho_c", scope: "read:user", refresh_token: "ghr_c", expires_in: 28800 },
    ];
    const kept: unknown[] = [];
    let answer = 0;
    const fetcher: typeof fetch = async (input) =>
      String(input) === "https://github.com/login/oauth/access_token" ? json(answers[answer]) : json({ id: 12345 });
    const sessions = new SessionStore(":memory:");
    try {
      const auth = new AuthProviders(config, sessions, fetcher, Date.now, (token, renewal) =>
        kept.push([token, renewal]),
      );

      for (answer = 0; answer < answers.length; answer++) {
        const start = await auth.start("github");
        await auth.complete("github", callback(start.authorizationUrl, start.browserBinding));
      }

      expect(kept).toEqual([
        ["gho_a", { refreshToken: "ghr_a", expiresInSeconds: 28800, refreshExpiresInSeconds: 15897600 }],
        ["gho_b", undefined],
      ]);
    } finally {
      sessions.close();
    }
  });

  test("rejects binding, provider, expired state, unsafe IDs and disallowed users without creating sessions", async () => {
    let now = Date.now();
    let id = 12345;
    let calls = 0;
    const fetcher: typeof fetch = async (url) => {
      calls++;
      return String(url).includes("access_token") ? json({ access_token: "token" }) : json({ id });
    };
    const sessions = new SessionStore(":memory:");
    try {
      const auth = new AuthProviders(config, sessions, fetcher, () => now);
      const first = await auth.start("github");
      await expect(
        auth.complete("github", callback(first.authorizationUrl, randomBytes(32).toString("base64url"))),
      ).rejects.toBeInstanceOf(AuthenticationError);
      await expect(auth.complete("github", callback(first.authorizationUrl, first.browserBinding))).rejects.toThrow();
      const second = await auth.start("github");
      await expect(auth.complete("oidc", callback(second.authorizationUrl, second.browserBinding))).rejects.toThrow();
      const third = await auth.start("github");
      now += 10 * 60 * 1000;
      await expect(auth.complete("github", callback(third.authorizationUrl, third.browserBinding))).rejects.toThrow();
      expect(calls).toBe(0);
      for (id of [12346, Number.MAX_SAFE_INTEGER + 1, -1]) {
        const start = await auth.start("github");
        await expect(auth.complete("github", callback(start.authorizationUrl, start.browserBinding))).rejects.toThrow();
      }
    } finally {
      sessions.close();
    }
  });

  test("verifies signed OIDC tokens, nonce, issuer, audience, timestamps and authorized party", async () => {
    const key = await generateKeyPair("RS256");
    const other = await generateKeyPair("RS256");
    const publicKey = { ...(await exportJWK(key.publicKey)), kid: "key", use: "sig", alg: "RS256" };
    const sessions = new SessionStore(":memory:");
    let claims: Record<string, unknown> = {};
    let signingKey = key.privateKey;
    let nonce = "";
    let challenge = "";
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/.well-known/openid-configuration")) {
        return json(metadata);
      }
      if (url === metadata.token_endpoint) {
        const body = init!.body as URLSearchParams;
        expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url")).toBe(challenge);
        expect((init!.headers as Record<string, string>).authorization).toBe(
          `Basic ${Buffer.from("oidc-id:oidc-secret").toString("base64")}`,
        );
        const now = Math.floor(Date.now() / 1000);
        const payload = {
          iss: config.oidc!.issuer,
          aud: config.oidc!.clientId,
          sub: "owner",
          nonce,
          iat: now,
          exp: now + 300,
          ...claims,
        };
        return json({
          id_token: await new SignJWT(payload).setProtectedHeader({ alg: "RS256", kid: "key" }).sign(signingKey),
        });
      }
      if (url === metadata.jwks_uri) {
        return json({ keys: [publicKey] });
      }
      throw new Error("unexpected request");
    };
    try {
      const auth = new AuthProviders(config, sessions, fetcher);
      async function attempt() {
        const start = await auth.start("oidc");
        const url = new URL(start.authorizationUrl);
        nonce = url.searchParams.get("nonce")!;
        challenge = url.searchParams.get("code_challenge")!;
        return auth.complete("oidc", callback(start.authorizationUrl, start.browserBinding));
      }
      const session = await attempt();
      expect(sessions.authenticate(config, session.token)).toEqual({
        provider: "oidc",
        issuer: config.oidc!.issuer,
        subject: "owner",
      });
      const now = Math.floor(Date.now() / 1000);
      for (const invalid of [
        { iss: "https://other.example" },
        { aud: "other-client" },
        { nonce: "wrong" },
        { sub: "not-allowed" },
        { exp: now - 60 },
        { iat: now + 120 },
        { aud: ["oidc-id", "other"] },
        { azp: "other" },
      ]) {
        claims = invalid;
        await expect(attempt()).rejects.toBeInstanceOf(AuthenticationError);
      }
      claims = {};
      signingKey = other.privateKey;
      await expect(attempt()).rejects.toBeInstanceOf(AuthenticationError);
    } finally {
      sessions.close();
    }
  });

  test("rejects untrusted metadata and bounded or redirected remote responses", async () => {
    const sessions = new SessionStore(":memory:");
    try {
      for (const invalid of [
        { ...metadata, issuer: "https://evil.example" },
        { ...metadata, token_endpoint: "http://id.example/token" },
        { ...metadata, jwks_uri: "https://user:password@id.example/keys" },
        { ...metadata, code_challenge_methods_supported: undefined },
        { ...metadata, code_challenge_methods_supported: ["plain"] },
        { ...metadata, token_endpoint_auth_methods_supported: ["none"] },
      ]) {
        const auth = new AuthProviders(config, sessions, async () => json(invalid));
        await expect(auth.start("oidc")).rejects.toBeInstanceOf(AuthenticationError);
      }
      const oversized = new AuthProviders(config, sessions, async () => new Response("x".repeat(256 * 1024 + 1)));
      await expect(oversized.start("oidc")).rejects.toBeInstanceOf(AuthenticationError);
      const misleading = new AuthProviders(
        config,
        sessions,
        async () =>
          new Response("x".repeat(256 * 1024 + 1), {
            headers: { "content-length": "1" },
          }),
      );
      await expect(misleading.start("oidc")).rejects.toBeInstanceOf(AuthenticationError);
      const redirected = new AuthProviders(config, sessions, async () => new Response(null, { status: 302 }));
      await expect(redirected.start("oidc")).rejects.toBeInstanceOf(AuthenticationError);
    } finally {
      sessions.close();
    }
  });

  test("rejects every cross-origin discovery endpoint before returning a URL or making another request", async () => {
    const sessions = new SessionStore(":memory:");
    try {
      for (const field of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
        for (const endpoint of [
          "https://evil.example/endpoint",
          "https://id.example.evil.example/endpoint",
          "https://id.example:8443/endpoint",
          "https://127.0.0.1/endpoint",
        ]) {
          const calls: string[] = [];
          const auth = new AuthProviders(config, sessions, async (input) => {
            calls.push(String(input));
            return json({ ...metadata, [field]: endpoint });
          });
          await expect(auth.start("oidc")).rejects.toBeInstanceOf(AuthenticationError);
          expect(calls).toEqual(["https://id.example/realm/.well-known/openid-configuration"]);
        }
      }
    } finally {
      sessions.close();
    }
  });

  test("permits explicitly trusted additional origins through a complete OIDC login", async () => {
    const key = await generateKeyPair("RS256");
    const publicKey = { ...(await exportJWK(key.publicKey)), kid: "key", use: "sig", alg: "RS256" };
    const extended = parseAuthConfig({
      ...config,
      oidc: { ...config.oidc, additionalEndpointOrigins: ["https://login.example", "https://keys.example:8443/"] },
    });
    const externalMetadata = {
      ...metadata,
      authorization_endpoint: "https://login.example/authorize",
      token_endpoint: "https://login.example/token",
      jwks_uri: "https://keys.example:8443/keys",
    };
    let nonce = "";
    const calls: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/.well-known/openid-configuration")) {
        return json(externalMetadata);
      }
      if (url === externalMetadata.token_endpoint) {
        const now = Math.floor(Date.now() / 1000);
        const idToken = await new SignJWT({
          iss: config.oidc!.issuer,
          aud: config.oidc!.clientId,
          sub: "owner",
          nonce,
          iat: now,
          exp: now + 300,
        })
          .setProtectedHeader({ alg: "RS256", kid: "key" })
          .sign(key.privateKey);
        return json({ id_token: idToken });
      }
      if (url === externalMetadata.jwks_uri) {
        return json({ keys: [publicKey] });
      }
      throw new Error("unexpected request");
    };
    const sessions = new SessionStore(":memory:");
    try {
      const auth = new AuthProviders(extended, sessions, fetcher);
      const start = await auth.start("oidc");
      nonce = new URL(start.authorizationUrl).searchParams.get("nonce")!;
      expect(new URL(start.authorizationUrl).origin).toBe("https://login.example");
      const session = await auth.complete("oidc", callback(start.authorizationUrl, start.browserBinding));
      expect(sessions.authenticate(extended, session.token)?.subject).toBe("owner");
      expect(calls).toEqual([
        "https://id.example/realm/.well-known/openid-configuration",
        externalMetadata.token_endpoint,
        externalMetadata.jwks_uri,
      ]);
    } finally {
      sessions.close();
    }
  });

  test("refuses token and JWKS redirects without following their locations", async () => {
    const sessions = new SessionStore(":memory:");
    try {
      for (const redirectAt of ["token", "keys"]) {
        const calls: string[] = [];
        const auth = new AuthProviders(config, sessions, async (input, init) => {
          const url = String(input);
          calls.push(url);
          expect(init?.redirect).toBe("error");
          if (url.endsWith("/.well-known/openid-configuration")) {
            return json(metadata);
          }
          if (url === metadata.token_endpoint && redirectAt === "keys") {
            return json({ id_token: "unused" });
          }
          return new Response(null, { status: 302, headers: { location: "https://evil.example/" } });
        });
        const start = await auth.start("oidc");
        await expect(
          auth.complete("oidc", callback(start.authorizationUrl, start.browserBinding)),
        ).rejects.toBeInstanceOf(AuthenticationError);
        expect(calls).toEqual([
          "https://id.example/realm/.well-known/openid-configuration",
          metadata.token_endpoint,
          ...(redirectAt === "keys" ? [metadata.jwks_uri] : []),
        ]);
      }
    } finally {
      sessions.close();
    }
  });

  test("times out stalled providers without leaking remote errors", async () => {
    vi.useFakeTimers();
    const sessions = new SessionStore(":memory:");
    try {
      const auth = new AuthProviders(config, sessions, async () => new Promise<Response>(() => {}));
      const pending = auth.start("oidc");
      const failure = expect(pending).rejects.toThrow("Authentication failed");
      await vi.advanceTimersByTimeAsync(5000);
      await failure;

      const failing = new AuthProviders(config, sessions, async () => {
        throw new Error("sensitive provider detail");
      });
      await expect(failing.start("oidc")).rejects.toThrow(/^Authentication failed$/);
    } finally {
      sessions.close();
      vi.useRealTimers();
    }
  });
});
