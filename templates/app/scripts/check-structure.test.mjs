import assert from "node:assert/strict";
import { test } from "node:test";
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
