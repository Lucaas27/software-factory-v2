import { expect, test } from "vitest";
import { devPageEnabled } from "./dev-enabled";

test("off for production", () => {
  expect(devPageEnabled("production")).toBe(false);
});

test("off when the mode is unset or unknown", () => {
  expect(devPageEnabled(undefined)).toBe(false);
  expect(devPageEnabled("")).toBe(false);
  expect(devPageEnabled("test")).toBe(false);
});

test("on for staging and development", () => {
  expect(devPageEnabled("staging")).toBe(true);
  expect(devPageEnabled("development")).toBe(true);
});
