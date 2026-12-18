import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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

test("declaration files and generated files are not code", () => {
  assert.equal(problem("chore: x", ["apps/api/src/env.d.ts", "packages/shared/src/generated/api.ts"]), null);
});

const script = fileURLToPath(new URL("./check-tests-changed.mjs", import.meta.url));

test("the CLI fails clearly when PR_TITLE is unset", () => {
  const env = { ...process.env };
  delete env.PR_TITLE;
  const run = spawnSync("node", [script], { env, encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /PR_TITLE/);
});

test("the CLI hints at fetch-depth when git fails, even through a symlink", () => {
  const root = mkdtempSync(join(tmpdir(), "changed-"));
  symlinkSync(dirname(script), join(root, "linked"));
  const run = spawnSync("node", [join(root, "linked/check-tests-changed.mjs")], {
    cwd: root,
    env: { ...process.env, PR_TITLE: "feat: x" },
    encoding: "utf8",
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /fetch-depth: 0/);
  rmSync(root, { recursive: true });
});
