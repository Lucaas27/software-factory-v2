import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ClaudeExpiryNotice, TokenList } from "../src/components/settings/tokens-card";
import { claudeExpiry } from "../src/secrets/expiry";

const day = 24 * 60 * 60 * 1_000;
const saved = Date.UTC(2026, 11, 1);
const claude = {
  name: "claude_oauth" as const, variable: "CLAUDE_CODE_OAUTH_TOKEN", source: "settings" as const, hint: "abcd",
  updatedAt: saved,
};

// `claude setup-token` makes a token that lasts a year.
test("the Claude token expires a year after it was saved, and is flagged for its last thirty days", () => {
  expect(claudeExpiry([claude], saved)).toEqual({ expiresAt: saved + 365 * day, daysLeft: 365, state: "ok" });
  expect(claudeExpiry([claude], saved + 335 * day)).toMatchObject({ daysLeft: 30, state: "soon" });
  expect(claudeExpiry([claude], saved + 334 * day)).toMatchObject({ daysLeft: 31, state: "ok" });
  expect(claudeExpiry([claude], saved + 365 * day)).toMatchObject({ daysLeft: 0, state: "expired" });
});

test("nothing is said about a token whose age is not known", () => {
  expect(claudeExpiry([], saved)).toBeNull();
  expect(claudeExpiry([{ ...claude, source: null, updatedAt: null }], saved)).toBeNull();
  // Set in the environment: the factory cannot tell when it was made, even if an older one is also saved.
  expect(claudeExpiry([{ ...claude, source: "environment" }], saved)).toBeNull();
});

test("Settings shows when the Claude token expires", () => {
  const output = renderToStaticMarkup(<TokenList tokens={[claude]} onChanged={() => {}} />);
  expect(output).toContain(`Expires about ${new Date(saved + 365 * day).toLocaleDateString()}`);
});

test("the dashboard warns only in the last thirty days and after", () => {
  const at = (now: number) => renderToStaticMarkup(<ClaudeExpiryNotice tokens={[claude]} now={now} />);

  expect(at(saved)).toBe("");
  expect(at(saved + 355 * day)).toContain("expires in about 10 days");
  expect(at(saved + 364 * day)).toContain("expires in about 1 day");
  expect(at(saved + 400 * day)).toContain("has probably expired");
  expect(at(saved + 400 * day)).toContain("href=\"/settings#tokens\"");
});
