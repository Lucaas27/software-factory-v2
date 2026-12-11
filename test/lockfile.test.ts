import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

test("the lockfile resolves dependencies through the public npm registry", () => {
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as {
    packages: Record<string, { resolved?: string }>;
  };
  const resolved = Object.values(lock.packages).flatMap((entry) => (entry.resolved ? [entry.resolved] : []));

  expect(resolved.length).toBeGreaterThan(0);
  expect(resolved.every((url) => new URL(url).origin === "https://registry.npmjs.org")).toBe(true);
});
