import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, expect, test, vi } from "vitest";
import { proxy } from "../src/proxy.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

test("CSP uses a per-request nonce and only trusted identity origins", () => {
  vi.stubEnv("FACTORY_DATABASE_PATH", join(tmpdir(), "factory-security.sqlite"));
  vi.stubEnv("FACTORY_PUBLIC_ORIGIN", "https://factory.example");
  vi.stubEnv("FACTORY_SESSION_SECRET", randomBytes(32).toString("base64url"));
  vi.stubEnv("FACTORY_OIDC_ISSUER", "https://identity.example/realm");
  vi.stubEnv("FACTORY_OIDC_CLIENT_ID", "client");
  vi.stubEnv("FACTORY_OIDC_CLIENT_SECRET", "secret");
  vi.stubEnv("FACTORY_OIDC_ALLOWED_SUBJECT", "owner");
  vi.stubEnv("FACTORY_OIDC_ADDITIONAL_ENDPOINT_ORIGINS", '["https://login.example"]');

  const first = proxy(new NextRequest("https://factory.example/"));
  const second = proxy(new NextRequest("https://factory.example/"));
  const policy = first.headers.get("content-security-policy")!;

  expect(policy).toContain("default-src 'self'");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).toContain("form-action 'self' https://github.com https://identity.example https://login.example");
  expect(policy).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
  expect(policy).not.toEqual(second.headers.get("content-security-policy"));
});

test("missing authentication configuration fails closed", () => {
  vi.stubEnv("FACTORY_PUBLIC_ORIGIN", "");
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

  try {
    expect(proxy(new NextRequest("https://factory.example/")).status).toBe(503);
    expect(log).toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});
