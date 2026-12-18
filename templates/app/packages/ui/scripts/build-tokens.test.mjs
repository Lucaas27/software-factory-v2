import assert from "node:assert/strict";
import { test } from "node:test";
import { buildTokens } from "./build-tokens.mjs";

const fixture = {
  colors: { primary: "#2563eb" },
  darkColors: { primary: "#60a5fa" },
  spacing: { sm: 8 },
  radius: { md: 8 },
};

test("turns tokens into typed exports", () => {
  const out = buildTokens(fixture);
  assert.match(out, /export const colors = \{\s*primary: "#2563eb"/);
  assert.match(out, /export const darkColors = \{\s*primary: "#60a5fa"/);
  assert.match(out, /export const spacing = \{\s*sm: 8/);
  assert.match(out, /export const radius = \{\s*md: 8/);
});

test("refuses a colour that is not a hex string", () => {
  assert.throws(() => buildTokens({ ...fixture, colors: { primary: "blue" } }), /primary/);
  assert.throws(() => buildTokens({ ...fixture, darkColors: { primary: 12 } }), /primary/);
});

test("refuses a non-numeric spacing value", () => {
  assert.throws(() => buildTokens({ ...fixture, spacing: { sm: "8px" } }), /sm/);
});
