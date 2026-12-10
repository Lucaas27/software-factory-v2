import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

// The worker runs TypeScript directly with Node's type stripping, which is stricter than the test
// transformer (no parameter properties, enums or namespaces). Loading the real entry point catches that.
test("the worker entry point loads under plain Node and reports its usage", () => {
  const result = spawnSync(process.execPath, ["scripts/worker.mjs"], {
    encoding: "utf8",
    env: { NODE_ENV: "test", PATH: process.env.PATH ?? "" },
  });

  expect(result.stderr).toContain("Usage: node scripts/worker.mjs");
  expect(result.stderr).not.toContain("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX");
  expect(result.status).not.toBe(0);
});
