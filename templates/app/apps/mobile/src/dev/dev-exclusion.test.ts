import { devBlockList, excludeDevRoute } from "../../metro.dev-exclusion";

test("excluded from production and from unset release builds", () => {
  expect(excludeDevRoute("production", "production")).toBe(true);
  expect(excludeDevRoute(undefined, "production")).toBe(true);
});

test("kept for staging, development and the local dev server", () => {
  expect(excludeDevRoute("staging", "production")).toBe(false);
  expect(excludeDevRoute("development", "production")).toBe(false);
  expect(excludeDevRoute(undefined, "development")).toBe(false);
});

test("the block list matches the dev route and screen only", () => {
  const blocked = (p: string) => devBlockList().some((re) => re.test(p));
  expect(blocked("/repo/apps/mobile/app/dev.tsx")).toBe(true);
  expect(blocked("/repo/apps/mobile/src/dev/dev.screen.tsx")).toBe(true);
  expect(blocked("/repo/apps/mobile/app/index.tsx")).toBe(false);
  expect(blocked("/repo/apps/mobile/src/dev/dev-enabled.ts")).toBe(false);
});
