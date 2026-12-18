import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findStructureProblems } from "./check-structure.mjs";

const mobile = (name, text) => ({ path: `apps/mobile/src/features/${name}`, text });

test("a feature importing another feature's file fails with file and line", () => {
  const problems = findStructureProblems([
    mobile("a/a.screen.tsx", 'import x from "react";\nimport { y } from "../b/x.ts";\n'),
  ]);
  assert.equal(problems.length, 1);
  assert.equal(problems[0].path, "apps/mobile/src/features/a/a.screen.tsx");
  assert.equal(problems[0].line, 2);
});

test("a multi-line import reports the line of the module path", () => {
  const problems = findStructureProblems([mobile("a/a.logic.ts", 'import {\n  y,\n} from "../b/internal.ts";\n')]);
  assert.equal(problems[0].line, 3);
});

test("importing inside the same feature or through packages/shared is fine", () => {
  const problems = findStructureProblems([
    mobile("a/a.screen.tsx", 'import { z } from "./z.ts";\nimport { s } from "@app/shared";\n'),
    mobile("a/use-a.ts", 'import { s } from "../../../../../packages/shared/src/index.ts";\n'),
  ]);
  assert.deepEqual(problems, []);
});

test("require and dynamic import of another feature fail too", () => {
  const problems = findStructureProblems([
    mobile("a/a.ts", 'const b = require("../b/x");\nconst c = await import("../c/y");\n'),
  ]);
  assert.deepEqual(
    problems.map((p) => p.line),
    [1, 2],
  );
});

test("apps other than api may not import the D1 binding or migrations", () => {
  const problems = findStructureProblems([
    { path: "apps/web/src/features/a/a.ts", text: 'import { env } from "cloudflare:workers";\n' },
    {
      path: "apps/mobile/src/features/a/a.ts",
      text: 'import m from "../../../../api/migrations/0001_init.sql";\n',
    },
    { path: "apps/web/src/features/a/b.ts", text: 'import q from "./q.sql";\n' },
  ]);
  assert.equal(problems.length, 3);
});

test("apps/api may use the D1 binding and migrations", () => {
  const problems = findStructureProblems([
    {
      path: "apps/api/src/features/a/a.ts",
      text: 'import { env } from "cloudflare:workers";\nimport m from "../../../migrations/0001.sql";\n',
    },
  ]);
  assert.deepEqual(problems, []);
});

test("aliases and package paths into another feature fail", () => {
  const problems = findStructureProblems([
    mobile("a/a.ts", 'import x from "@/features/b/x";\nimport y from "@app/mobile/src/features/b/y.ts";\n'),
  ]);
  assert.deepEqual(
    problems.map((p) => p.line),
    [1, 2],
  );
});

test("aliases into the feature's own folder are fine", () => {
  assert.deepEqual(findStructureProblems([mobile("a/a.ts", 'import x from "@/features/a/x";\n')]), []);
});

test("export from, export *, import type and directory imports are all checked", () => {
  const problems = findStructureProblems([
    mobile(
      "a/a.ts",
      [
        'export { x } from "../b/x.ts";',
        'export * from "../b/y.ts";',
        'import type { T } from "../b/t.ts";',
        'import z from "../b";',
        'import w from "./sub/deep.ts";',
        "",
      ].join("\n"),
    ),
  ]);
  assert.deepEqual(
    problems.map((p) => p.line),
    [1, 2, 3, 4],
  );
});

test("query suffixes and a bare migrations folder do not hide SQL", () => {
  const problems = findStructureProblems([
    { path: "apps/web/src/a.ts", text: 'import q from "./q.sql?raw";\nimport m from "../../api/migrations";\n' },
  ]);
  assert.equal(problems.length, 2);
});

const script = fileURLToPath(new URL("./check-structure.mjs", import.meta.url));

function makeFixture(withViolation) {
  const root = mkdtempSync(join(tmpdir(), "structure-"));
  mkdirSync(join(root, "apps/mobile/src/features/a"), { recursive: true });
  writeFileSync(
    join(root, "apps/mobile/src/features/a/a.ts"),
    withViolation ? 'import x from "../b/x.ts";\n' : "export const a = 1;\n",
  );
  symlinkSync(dirname(script), join(root, "linked-scripts"));
  return root;
}

test("the CLI exits 1 on a violation even when started through a symlink", () => {
  const root = makeFixture(true);
  const run = spawnSync("node", [join(root, "linked-scripts/check-structure.mjs")], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /a\.ts:1 /);
  rmSync(root, { recursive: true });
});

test("the CLI exits 0 on a clean project and 1 when it scans nothing", () => {
  const clean = makeFixture(false);
  const ok = spawnSync("node", [script], { cwd: clean, encoding: "utf8" });
  assert.equal(ok.status, 0);
  rmSync(clean, { recursive: true });
  const empty = mkdtempSync(join(tmpdir(), "structure-"));
  const none = spawnSync("node", [script], { cwd: empty, encoding: "utf8" });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no source files/);
  rmSync(empty, { recursive: true });
});
