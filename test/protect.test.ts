import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { canBeKept, protectedHosts, suggestedProtection, usesModelHost } from "../src/secrets/protect.ts";
import { standInFor } from "../src/secrets/stand-in.ts";

const key = randomBytes(32);

test("a stand-in has the value's prefix, length and character set", () => {
  const value = `sbp_${"0123456789abcdef".repeat(2)}01234567`;
  const standIn = standInFor(key, "attempt-1", "SUPABASE_ACCESS_TOKEN", value);

  expect(standIn).toMatch(/^sbp_[0-9a-f]{40}$/);
  expect(standIn).not.toBe(value);
  expect(standInFor(key, "attempt-1", "SUPABASE_ACCESS_TOKEN", value)).toBe(standIn);
  expect(standInFor(key, "attempt-2", "SUPABASE_ACCESS_TOKEN", value)).not.toBe(standIn);
  expect(standInFor(key, "a", "N", "Ab1-Cd2_efgh")).toMatch(/^[A-Z][a-z]\d-[A-Z][a-z]\d_[a-z]{4}$/);
});

test("hosts are exact public names", () => {
  expect(protectedHosts.parse(["API.Cloudflare.com"])).toEqual(["api.cloudflare.com"]);

  for (const bad of [
    "127.0.0.1",
    "localhost",
    "*.supabase.co",
    "https://api.supabase.com",
    "api.supabase.com:443",
    "gateway",
  ]) {
    expect(protectedHosts.safeParse([bad]).success, bad).toBe(false);
  }

  expect(protectedHosts.safeParse([]).success).toBe(false);
});

test("an agent's own model hosts are known", () => {
  expect(usesModelHost("codex", ["api.openai.com"])).toBe(true);
  expect(usesModelHost("claude", ["api.openai.com"])).toBe(false);
  expect(usesModelHost("claude", ["api.cloudflare.com", "anthropic.com"])).toBe(true);
  expect(usesModelHost("copilot", ["api.github.com"])).toBe(true);
});

test("known names suggest their host", () => {
  expect(suggestedProtection("CLOUDFLARE_API_TOKEN")).toEqual({ hosts: ["api.cloudflare.com"], inBody: false });
  expect(suggestedProtection("DATABASE_URL")).toBeNull();
});

test("only a value whose stand-in would differ enough can be kept", () => {
  for (const value of ["sbp_0123abcd", "correct-horse-battery", "a".repeat(8)]) {
    expect(canBeKept(value), value).toBe(true);
  }

  // Punctuation, other alphabets and the prefix stay as they are in a stand-in.
  for (const value of ["secret_!@#$%^&*", "Pa-$$$$$$$$$$", "пароль-секретный12345678", "sbp_1234567"]) {
    expect(canBeKept(value), value).toBe(false);
  }
});
