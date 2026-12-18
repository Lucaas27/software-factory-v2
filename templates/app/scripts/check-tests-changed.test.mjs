import assert from "node:assert/strict";
import { test } from "node:test";
import { testChangeProblem } from "./check-tests-changed.mjs";

const problem = (title, changed) => testChangeProblem({ title, changed });

test("docs-only change passes", () => {
  assert.equal(problem("docs: x", ["README.md"]), null);
});

test("code without a test fails", () => {
  assert.equal(typeof problem("feat: x", ["apps/api/src/a.ts"]), "string");
  assert.equal(typeof problem("feat: x", ["apps/mobile/app/index.tsx"]), "string");
  assert.equal(typeof problem("fix: x", ["packages/shared/src/a.ts"]), "string");
  assert.equal(typeof problem("fix: x", ["scripts/a.mjs"]), "string");
});

test("code with a test passes", () => {
  assert.equal(problem("feat: x", ["apps/api/src/a.ts", "apps/api/src/a.test.ts"]), null);
});

test("docs and style titles are exempt, with or without a scope", () => {
  assert.equal(problem("style: x", ["apps/api/src/a.ts"]), null);
  assert.equal(problem("docs(readme): x", ["apps/api/src/a.ts"]), null);
  assert.equal(problem("style(ui)!: x", ["apps/api/src/a.ts"]), null);
});

test("tests, lockfiles, design, markdown, workflows and json config alone pass", () => {
  assert.equal(
    problem("chore: x", [
      "apps/api/src/a.test.ts",
      "package-lock.json",
      "design/tokens.json",
      "docs/a.md",
      ".github/workflows/ci.yml",
      "apps/mobile/app.json",
      "apps/mobile/src/b.spec.tsx",
    ]),
    null,
  );
});
