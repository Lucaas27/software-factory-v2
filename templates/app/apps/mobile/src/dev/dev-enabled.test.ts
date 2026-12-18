import { devEnabled } from "./dev-enabled";

test("off for a production build", () => {
  expect(devEnabled("production", false)).toBe(false);
});

test("off when the variant is unset outside the dev server", () => {
  expect(devEnabled(undefined, false)).toBe(false);
});

test("on for staging and development builds", () => {
  expect(devEnabled("staging", false)).toBe(true);
  expect(devEnabled("development", false)).toBe(true);
});

test("on in the local dev server whatever the variant", () => {
  expect(devEnabled(undefined, true)).toBe(true);
});

test("the real function, unmocked, follows __DEV__ (true under jest)", () => {
  expect(devEnabled()).toBe(__DEV__);
});
