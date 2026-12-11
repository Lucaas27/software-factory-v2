import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthProviders } from "../src/auth/providers.ts";
import { readServerAuthConfig } from "../src/server/auth/config.ts";
import { AuthHttp } from "../src/server/auth/http.ts";
import { isLocalRequest } from "../src/server/auth/local.ts";
import { SessionStore } from "../src/storage/sessions.ts";

const databasePath = join(tmpdir(), "factory-local.sqlite");

function http(env: Record<string, string>) {
  const { auth } = readServerAuthConfig({ FACTORY_DATABASE_PATH: databasePath, ...env });
  const sessions = new SessionStore(":memory:");

  return { auth, sessions, http: new AuthHttp(auth, new AuthProviders(auth, sessions), sessions) };
}

function request(headers: Record<string, string>, method = "GET"): Request {
  return new Request("http://localhost:3000/api/v1/jobs", { method, headers });
}

test("local mode needs only a database path and is off unless asked for", () => {
  expect(readServerAuthConfig({ FACTORY_DATABASE_PATH: databasePath, FACTORY_LOCAL_MODE: "1" }).auth.local).toBe(true);
  expect(() => readServerAuthConfig({ FACTORY_DATABASE_PATH: databasePath })).toThrow();
  expect(() => readServerAuthConfig({ FACTORY_DATABASE_PATH: databasePath, FACTORY_LOCAL_MODE: "true" })).toThrow();
  expect(() => parseAuthConfig({ publicOrigin: "https://x.example", sessionSecret: "A".repeat(43) })).toThrow();
});

test("only a request that comes straight to a loopback address counts as local", () => {
  const local = (headers: Record<string, string>) => isLocalRequest(new Headers(headers));

  expect(local({ host: "localhost:3000" })).toBe(true);
  expect(local({ host: "127.0.0.1:3000" })).toBe(true);
  expect(local({ host: "[::1]:3000" })).toBe(true);
  expect(local({ host: "localhost" })).toBe(true);
  expect(local({})).toBe(false);
  expect(local({ host: "factory.example" })).toBe(false);
  expect(local({ host: "localhost.evil.example" })).toBe(false);
  expect(local({ host: "evil.example:3000@localhost" })).toBe(false);
  // Next.js adds these itself for a direct request.
  expect(
    local({
      host: "localhost:3000",
      "x-forwarded-for": "::1",
      "x-forwarded-host": "localhost:3000",
      "x-forwarded-port": "3000",
      "x-forwarded-proto": "http",
    }),
  ).toBe(true);
  expect(local({ host: "localhost:3000", "x-forwarded-for": "::ffff:127.0.0.1" })).toBe(true);
  expect(local({ host: "localhost:3000", "x-forwarded-for": "203.0.113.5" })).toBe(false);
  expect(local({ host: "localhost:3000", "x-forwarded-for": "127.0.0.1, 203.0.113.5" })).toBe(false);
  expect(local({ host: "localhost:3000", "x-forwarded-host": "factory.example" })).toBe(false);
  expect(local({ host: "localhost:3000", "x-forwarded-proto": "https" })).toBe(false);
  expect(local({ host: "localhost:3000", "cf-connecting-ip": "203.0.113.5" })).toBe(false);
  expect(local({ host: "localhost:3000", forwarded: "for=203.0.113.5" })).toBe(false);
  expect(local({ host: "localhost:3000", via: "1.1 proxy" })).toBe(false);
});

test("in local mode a local request is signed in and its writes need a same-origin Origin", () => {
  const { http: local, sessions } = http({ FACTORY_LOCAL_MODE: "1" });

  try {
    expect(local.authenticate(request({ host: "localhost:3000" }))).toEqual({ provider: "local" });
    expect(local.authenticate(request({ host: "factory.example" }))).toBeNull();
    expect(local.authenticate(request({ host: "localhost:3000", "x-forwarded-for": "1.2.3.4" }))).toBeNull();

    const write = (headers: Record<string, string>) => local.hasTrustedOrigin(request(headers, "POST"));

    expect(write({ host: "localhost:3000", origin: "http://localhost:3000" })).toBe(true);
    expect(write({ host: "localhost:3000", origin: "http://localhost:3000", "sec-fetch-site": "same-origin" })).toBe(
      true,
    );
    expect(write({ host: "localhost:3000" })).toBe(false);
    expect(write({ host: "localhost:3000", origin: "null" })).toBe(false);
    expect(write({ host: "localhost:3000", origin: "https://evil.example" })).toBe(false);
    expect(write({ host: "localhost:3000", origin: "http://localhost:3001" })).toBe(false);
    expect(write({ host: "localhost:3000", origin: "http://localhost:3000", "sec-fetch-site": "cross-site" })).toBe(
      false,
    );
  } finally {
    sessions.close();
  }
});

test("without local mode a loopback request is not signed in", () => {
  const { http: hosted, sessions } = http({
    FACTORY_PUBLIC_ORIGIN: "https://factory.example",
    FACTORY_SESSION_SECRET: "A".repeat(43),
    FACTORY_GITHUB_CLIENT_ID: "c",
    FACTORY_GITHUB_CLIENT_SECRET: "s",
    FACTORY_GITHUB_ALLOWED_USER_ID: "1",
  });

  try {
    expect(hosted.authenticate(request({ host: "localhost:3000" }))).toBeNull();
  } finally {
    sessions.close();
  }
});
