import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { authorizeUrl, credential, discover, exchange, register, SignInNeededError } from "../src/gateway/oauth.ts";
import { ConnectionStore } from "../src/storage/connections.ts";
import { SignInStore } from "../src/storage/sign-ins.ts";
import { fakeOauth, issuer, server } from "./fake-oauth.ts";

const key = randomBytes(32);
const redirect = "https://factory.example/api/v1/connections/oauth/callback";

async function world(options: Parameters<typeof fakeOauth>[0] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-oauth-"));
  const path = join(dir, "factory.sqlite");
  const connections = new ConnectionStore(path, { secretKey: key });
  const signIns = new SignInStore(path, { secretKey: key });
  const fake = fakeOauth(options);
  const { id } = connections.add({ name: "docs", url: server });
  const client = await register(await discover(server, fake.fetcher), redirect, fake.fetcher);
  return {
    path,
    id,
    connections,
    signIns,
    client,
    ...fake,
    signIn: async (now = Date.now()) =>
      signIns.saveSignIn(id, client, await exchange(client, { code: "c", verifier: "v" }, fake.fetcher, now)),
    get: ({ rejected, now }: { rejected?: string; now?: () => number } = {}) =>
      credential({ connections, signIns, fetcher: fake.fetcher, now }, "docs", { rejected }),
    remove: () => {
      signIns.close();
      connections.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("discovery follows the server's challenge, and keeps what the flow needs", async () => {
  const { fetcher, seen } = fakeOauth();

  await expect(discover(server, fetcher)).resolves.toEqual({
    issuer,
    authorizationEndpoint: `${issuer}/authorize`,
    tokenEndpoint: `${issuer}/token`,
    registrationEndpoint: `${issuer}/register`,
    resource: server,
    scope: "read write offline_access",
    authMethods: ["client_secret_basic"],
    issParameter: true,
  });
  expect(seen.map((item) => item.url)).toContain("https://mcp.example.com/meta");
});

test("without a challenge the well-known address is tried, with the server's path", async () => {
  const { fetcher, seen } = fakeOauth({ challenge: null });
  const found = await discover(server, fetcher);

  expect(found.scope).toBeNull();
  expect(seen.map((item) => item.url)).toContain("https://mcp.example.com/.well-known/oauth-protected-resource/mcp");
});

test.each([
  ["without PKCE", { metadata: { code_challenge_methods_supported: ["plain"] } }, /PKCE/],
  ["without registration", { metadata: { registration_endpoint: undefined } }, /token/],
  ["naming another server's resource", { resource: { resource: "https://api.other.com/mcp" } }, /another server/],
  ["whose metadata names another issuer", { metadata: { issuer: "https://evil.example" } }, /sign-in details/],
  ["with a plain http endpoint", { metadata: { token_endpoint: "http://auth.example.com/token" } }, /sign-in details/],
  [
    "sending the person to another service's page",
    { metadata: { authorization_endpoint: "https://api.supabase.com/v1/oauth/authorize" } },
    /sign-in details/,
  ],
  [
    "taking the code somewhere else",
    { metadata: { token_endpoint: "https://other.example/token" } },
    /sign-in details/,
  ],
  ["with a private endpoint", { metadata: { authorization_endpoint: "https://10.0.0.1/a" } }, /sign-in details/],
])("a server %s is refused", async (_why, options, message) => {
  await expect(discover(server, fakeOauth(options).fetcher)).rejects.toThrow(message);
});

test("the person is sent off with a challenge, a state and the resource, and the code comes back with the proof", async () => {
  const w = await world();

  try {
    const url = new URL(authorizeUrl(w.client, { state: "s1", verifier: "proof" }));

    expect(url.origin + url.pathname).toBe(`${issuer}/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "factory-client",
      redirect_uri: redirect,
      state: "s1",
      code_challenge: createHash("sha256").update("proof").digest("base64url"),
      code_challenge_method: "S256",
      resource: server,
      scope: "read write offline_access",
    });
    await exchange(w.client, { code: "the-code", verifier: "proof" }, w.fetcher);
    const sent = w.tokens()[0]!;
    expect(Object.fromEntries(new URLSearchParams(sent.body))).toEqual({
      grant_type: "authorization_code",
      code: "the-code",
      code_verifier: "proof",
      redirect_uri: redirect,
      resource: server,
      client_id: "factory-client",
    });
    expect(sent.headers.get("authorization")).toBe(
      `Basic ${Buffer.from("factory-client:client-secret").toString("base64")}`,
    );
  } finally {
    w.remove();
  }
});

test("tokens and the client secret are sealed, and the connection says it is signed in", async () => {
  const w = await world();

  try {
    await w.signIn();

    expect(w.connections.get(w.id)).toMatchObject({ auth: "oauth", signInNeeded: false, hint: "" });
    expect(JSON.stringify(w.connections.list())).not.toContain("access-1");
    await expect(w.get()).resolves.toMatchObject({ url: server, token: "access-1" });
  } finally {
    w.remove();
  }
});

test("under a minute left, the token is renewed and the new refresh token is kept", async () => {
  const w = await world();

  try {
    await w.signIn();
    const later = () => Date.now() + 3_600_000 - 30_000;

    await expect(w.get({ now: later })).resolves.toMatchObject({ token: "access-2" });
    expect(new URLSearchParams(w.tokens().at(-1)!.body).get("refresh_token")).toBe("refresh-1");
    await expect(w.get({ rejected: "access-2" })).resolves.toMatchObject({ token: "access-3" });
    expect(new URLSearchParams(w.tokens().at(-1)!.body).get("refresh_token")).toBe("refresh-2");
  } finally {
    w.remove();
  }
});

test("two processes finding the token expired renew it once, and both get the new one", async () => {
  const w = await world();
  const connections = new ConnectionStore(w.path, { secretKey: key });
  const signIns = new SignInStore(w.path, { secretKey: key });

  try {
    await w.signIn(Date.now() - 3_600_000);
    const before = w.tokens().length;
    const found = await Promise.all([
      w.get(),
      credential({ connections, signIns, fetcher: w.fetcher }, "docs"),
      w.get(),
    ]);

    expect(found.map((item) => item!.token)).toEqual(["access-2", "access-2", "access-2"]);
    expect(w.tokens()).toHaveLength(before + 1);
  } finally {
    signIns.close();
    connections.close();
    w.remove();
  }
});

test("a sign-in the service has revoked is marked, and nothing more is asked of it", async () => {
  let revoked = false;
  const w = await world({
    token: () =>
      revoked
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : Response.json({ access_token: "a", refresh_token: "r", token_type: "bearer", expires_in: 10 }),
  });

  try {
    await w.signIn();
    revoked = true;

    await expect(w.get()).rejects.toThrow(SignInNeededError);
    expect(w.connections.get(w.id).signInNeeded).toBe(true);
    const asked = w.tokens().length;
    await expect(w.get()).rejects.toThrow(SignInNeededError);
    expect(w.tokens()).toHaveLength(asked);
  } finally {
    w.remove();
  }
});

test("a service that is only down keeps the sign-in, and the next call tries again", async () => {
  let down = false;
  const w = await world({
    token: () =>
      down
        ? new Response("oops", { status: 503 })
        : Response.json({ access_token: "a", refresh_token: "r", token_type: "Bearer", expires_in: 10 }),
  });

  try {
    await w.signIn();
    down = true;
    const later = () => Date.now() + 20_000;
    await expect(w.get({ now: later })).rejects.toThrow("did not answer");
    expect(w.connections.get(w.id).signInNeeded).toBe(false);
    down = false;
    await expect(w.get({ now: later })).resolves.toMatchObject({ token: "a" });
  } finally {
    w.remove();
  }
});

test.each([
  ["succeeds", () => Response.json({ access_token: "late", refresh_token: "late", token_type: "Bearer" })],
  ["is refused", () => Response.json({ error: "invalid_grant" }, { status: 400 })],
])("a renewal that %s after the person has signed in again changes nothing", async (_how, late) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let renewing = false;
  const w = await world({
    token: async (form) => {
      if (form.get("grant_type") !== "refresh_token") {
        return Response.json({ access_token: "first", refresh_token: "r", token_type: "Bearer", expires_in: 10 });
      }

      renewing = true;
      await held;
      return late();
    },
  });

  try {
    await w.signIn();
    const running = w.get();
    await expect.poll(() => renewing).toBe(true);
    w.signIns.saveSignIn(w.id, w.client, { access: "again", refresh: "r2", expiresAt: 0 });
    release();

    await expect(running).resolves.toMatchObject({ token: "again" });
    expect(w.connections.get(w.id).signInNeeded).toBe(false);
    expect(w.signIns.tokens(w.id)).toMatchObject({ access: "again", refresh: "r2" });
  } finally {
    w.remove();
  }
});

test.each([400, 401])("a renewal answered %i in another shape also asks to sign in again", async (status) => {
  let first = true;
  const w = await world({
    token: () => {
      if (!first) {
        return Response.json({ message: "Unauthorized" }, { status });
      }

      first = false;
      return Response.json({ access_token: "a", refresh_token: "r", token_type: "Bearer", expires_in: 10 });
    },
  });

  try {
    await w.signIn();

    await expect(w.get()).rejects.toThrow(SignInNeededError);
    expect(w.connections.get(w.id).signInNeeded).toBe(true);
  } finally {
    w.remove();
  }
});

test("a hiccup at the service in the last minute does not fail a call whose token still holds", async () => {
  let down = false;
  const w = await world({
    token: () =>
      down
        ? new Response("oops", { status: 503 })
        : Response.json({ access_token: "a", refresh_token: "r", token_type: "Bearer", expires_in: 40 }),
  });

  try {
    await w.signIn();
    down = true;

    await expect(w.get()).resolves.toMatchObject({ token: "a" });
    await expect(w.get({ rejected: "a" })).rejects.toThrow("did not answer");
  } finally {
    w.remove();
  }
});

test.each([
  ["no token type", { expires_in: 3600 }],
  ["no useful lifetime", { token_type: "Bearer", expires_in: 0 }],
])("a renewal with %s still keeps its new refresh token", async (_why, extra) => {
  let count = 0;
  const w = await world({
    token: () => {
      count++;
      return Response.json(
        count === 1
          ? { access_token: "a", refresh_token: "r1", token_type: "Bearer", expires_in: 10 }
          : { access_token: "b", refresh_token: "r2", ...extra },
      );
    },
  });

  try {
    await w.signIn();

    await expect(w.get()).resolves.toMatchObject({ token: "b" });
    expect(w.signIns.tokens(w.id)!.refresh).toBe("r2");
  } finally {
    w.remove();
  }
});

test("a state works once, only in the browser that started it, and not after ten minutes", async () => {
  const w = await world();

  try {
    const start = (state: string) =>
      w.signIns.startFlow(
        { state, binding: "browser", connectionId: w.id, verifier: "proof", client: w.client },
        1_000,
      );
    start("one");

    expect(w.signIns.takeFlow("other", "browser", 2_000)).toBeNull();
    expect(w.signIns.takeFlow("one", "another browser", 2_000)).toBeNull();
    expect(w.signIns.takeFlow("one", "browser", 2_000)).toEqual({
      connectionId: w.id,
      verifier: "proof",
      client: w.client,
    });
    expect(w.signIns.takeFlow("one", "browser", 2_000)).toBeNull();
    start("two");
    expect(w.signIns.takeFlow("two", "browser", 1_000 + 600_001)).toBeNull();
  } finally {
    w.remove();
  }
});

test("a call waiting on another's renewal gets the token in hand while it still holds", async () => {
  const w = await world({ expiresIn: 55 });

  try {
    await w.signIn();
    // Someone else is renewing, and does not finish.
    w.signIns.claimRefresh(w.id, w.signIns.tokens(w.id)!.version, Date.now(), Date.now() + 120_000);
    vi.useFakeTimers();
    const waiting = w.get();
    const settled = expect(waiting).resolves.toMatchObject({ token: "access-1" });
    await vi.advanceTimersByTimeAsync(31_000);
    await settled;
  } finally {
    vi.useRealTimers();
    w.remove();
  }
});
