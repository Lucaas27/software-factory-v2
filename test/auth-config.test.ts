import { randomBytes } from "node:crypto";
import { describe, expect, test } from "vitest";
import { AuthConfigurationError, isAllowedVerifiedIdentity, parseAuthConfig } from "../src/auth/config.ts";

const secret = randomBytes(32).toString("base64url");

const valid = {
  publicOrigin: "https://factory.example",
  sessionSecret: secret,
  github: {
    clientId: "client-id",
    clientSecret: "client-secret",
    allowedUserId: "12345",
  },
  oidc: {
    issuer: "https://identity.example/realm",
    clientId: "oidc-client",
    clientSecret: "oidc-secret",
    allowedSubject: "owner-subject",
  },
};

describe("authentication configuration", () => {
  test("requires secure origins, complete providers and an explicit identity allowlist", () => {
    expect(() => parseAuthConfig(valid)).not.toThrow();
    // TLS is the reverse proxy's job, so http is accepted for the app's own origin; other schemes are not.
    expect(() => parseAuthConfig({ ...valid, publicOrigin: "http://factory.example" })).not.toThrow();
    expect(() => parseAuthConfig({ ...valid, publicOrigin: "ftp://factory.example" })).toThrow();
    expect(() => parseAuthConfig({ ...valid, publicOrigin: "https://factory.example/path" })).toThrow();
    expect(() => parseAuthConfig({ ...valid, publicOrigin: "https://user@factory.example" })).toThrow();
    expect(() => parseAuthConfig({ ...valid, sessionSecret: "too-short" })).toThrow();
    expect(() => parseAuthConfig({ ...valid, sessionSecret: `${"A".repeat(42)}B` })).toThrow();
    expect(() => parseAuthConfig({ ...valid, github: undefined, oidc: undefined })).toThrow();
    expect(() => parseAuthConfig({ ...valid, github: { clientId: "partial" } })).toThrow();
    expect(() =>
      parseAuthConfig({
        ...valid,
        oidc: { ...valid.oidc, issuer: "https://identity.example/realm?tenant=other" },
      }),
    ).toThrow();
  });

  test("configuration errors do not disclose secrets", () => {
    const sensitive = "do-not-show-this-secret";

    try {
      parseAuthConfig({ ...valid, sessionSecret: sensitive });
      throw new Error("expected invalid configuration");
    } catch (error) {
      expect(error).toBeInstanceOf(AuthConfigurationError);
      expect(String(error)).not.toContain(sensitive);
    }
  });

  test("additional OIDC endpoint origins must be bounded, explicit HTTPS origins", () => {
    const withOrigins = (additionalEndpointOrigins: unknown) => ({
      ...valid,
      oidc: { ...valid.oidc, additionalEndpointOrigins },
    });

    expect(() => parseAuthConfig(withOrigins(["https://keys.example:8443", "https://login.example/"]))).not.toThrow();
    for (const origin of [
      "http://keys.example",
      "https://keys.example/path",
      "https://keys.example?",
      "https://keys.example#",
      "https://user:password@keys.example",
      "https://*.example",
    ]) {
      expect(() => parseAuthConfig(withOrigins([origin]))).toThrow();
    }
    expect(() => parseAuthConfig(withOrigins(Array(17).fill("https://keys.example")))).toThrow();
  });
});

test("only exact allowlisted stable identities are authorized", () => {
  const config = parseAuthConfig(valid);

  expect(isAllowedVerifiedIdentity(config, { provider: "github", subject: "12345" })).toBe(true);
  expect(isAllowedVerifiedIdentity(config, { provider: "github", subject: "12346" })).toBe(false);
  expect(isAllowedVerifiedIdentity(config, { provider: "github", subject: "012345" })).toBe(false);
  expect(isAllowedVerifiedIdentity(config, { provider: "github", subject: "owner-login" })).toBe(false);
  expect(
    isAllowedVerifiedIdentity(config, {
      provider: "oidc",
      issuer: valid.oidc.issuer,
      subject: "owner-subject",
    }),
  ).toBe(true);
  expect(
    isAllowedVerifiedIdentity(config, {
      provider: "oidc",
      issuer: "https://other.example/realm",
      subject: "owner-subject",
    }),
  ).toBe(false);
  expect(
    isAllowedVerifiedIdentity(config, {
      provider: "oidc",
      issuer: valid.oidc.issuer,
      subject: "different-subject",
    }),
  ).toBe(false);
  expect(isAllowedVerifiedIdentity(config, { provider: "unknown", subject: "12345" })).toBe(false);
  expect(isAllowedVerifiedIdentity(config, { provider: "oidc", subject: "owner-subject" })).toBe(false);

  const githubOnly = parseAuthConfig({ ...valid, oidc: undefined });
  expect(
    isAllowedVerifiedIdentity(githubOnly, {
      provider: "oidc",
      issuer: valid.oidc.issuer,
      subject: "owner-subject",
    }),
  ).toBe(false);
});
