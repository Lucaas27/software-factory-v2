import { devEnabled } from "./dev-enabled";

test("off for a production build", () => {
  expect(devEnabled("production")).toBe(false);
});

test("on for staging and for a local run with no variant", () => {
  expect(devEnabled("staging")).toBe(true);
  expect(devEnabled(undefined)).toBe(true);
});
