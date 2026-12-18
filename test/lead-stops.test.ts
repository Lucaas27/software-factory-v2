import { expect, test } from "vitest";
import { stopMatches, tooManyFiles, unallowed } from "../src/lead/stops.ts";

const workflow = ".github/workflows/a.yml";
const migration = "supabase/migrations/1.sql";
const added = (...lines: string[]) => ["@@ -1,0 +1,9 @@", ...lines.map((line) => `+${line}`)].join("\n");
const stops = (path: string, patch: string | null, known: string[] = []) =>
  stopMatches([{ path, patch }], new Set(known)).map((match) => match.stop);

test.each([
  ["a secret nobody used before", workflow, added(`key: ${"$"}{{ secrets.NEW_KEY }}`), ["access"]],
  ["production in a workflow", workflow, added("environment: production"), ["release"]],
  ["production in a deploy setting", "fly.toml", added("app = 'shop-production'"), ["release"]],
  ["a production setting a later deploy uses", "backend/wrangler.toml", added("[[env.production.ratelimits]]"), []],
  ["a Worker's settings that could not be read", "backend/wrangler.toml", null, ["release"]],
  ["production in ordinary code", "src/a.ts", added("if (production) {}"), []],
  ["a dropped table", "src/a.ts", added("DROP TABLE users;"), ["data_deletion"]],
  ["a dropped column", migration, added("ALTER TABLE users DROP COLUMN name;"), ["data_deletion"]],
  ["truncate in small letters", "src/a.ts", added("truncate table x"), ["data_deletion"]],
  ["the word truncate in a comment", "src/a.ts", added("// truncate the text"), []],
  ["a short truncate in a migration", migration, added("TRUNCATE users;"), ["data_deletion"]],
  ["a delete of every row", "src/a.ts", added("DELETE FROM users;"), ["data_deletion"]],
  ["a delete of one row in code", "src/a.ts", added("DELETE FROM users WHERE id = ?"), []],
  ["its WHERE on the next line", "src/a.ts", added("DELETE FROM users", "WHERE id = ?;"), []],
  [
    "a WHERE that belongs to another statement",
    "src/a.ts",
    added("DELETE FROM users;", "SELECT 1 WHERE 1;"),
    ["data_deletion"],
  ],
  ["a delete in a migration", migration, added("DELETE FROM users WHERE id = 1;"), ["data_deletion"]],
  ["a dropped policy", migration, added("DROP POLICY p ON t;"), []],
  ["a dropped index", migration, added("DROP INDEX i;"), []],
  ["a cascade", migration, added("REFERENCES t ON DELETE CASCADE"), []],
  ["a test", "test/a.test.ts", added("DROP TABLE x"), []],
  ["a picture", "logo.png", null, []],
  ["a workflow that could not be read", workflow, null, ["access", "release"]],
  ["a migration that could not be read", migration, null, ["data_deletion"]],
])("%s", (_name, path, patch, expected) => {
  expect(stops(path, patch).sort()).toEqual(expected);
});

test("a secret already used on the default branch is not new", () => {
  expect(stops(workflow, added(`key: ${"$"}{{ secrets.NEW_KEY }}`), ["NEW_KEY"])).toEqual([]);
});

test("taking a production line out counts as well, but taking a DROP out does not", () => {
  expect(stops(workflow, "@@ -1 +0,0 @@\n-environment: production")).toEqual(["release"]);
  expect(stops(migration, "@@ -1 +0,0 @@\n-DROP TABLE users;")).toEqual([]);
});

test("an unread change says so", () => {
  expect(stopMatches([{ path: migration, patch: null }], new Set())[0].line).toBe("The change could not be read");
});

test("what was allowed is not asked again, and anything new is", () => {
  const first = stopMatches([{ path: migration, patch: added("DROP TABLE a;") }], new Set());
  const both = stopMatches([{ path: migration, patch: added("DROP TABLE a;", "DROP TABLE b;") }], new Set());
  expect(unallowed(first, first)).toEqual([]);
  expect(unallowed(both, first).map((match) => match.line)).toEqual(["DROP TABLE b;"]);
});

test.each([
  ["every secret handed to another workflow", "secrets: inherit"],
  ["every secret read at once", `all: ${"$"}{{ toJSON(secrets) }}`],
])("%s is new access", (_name, line) => {
  expect(stops(workflow, added(line))).toEqual(["access"]);
});

test("an Allow for a file that could not be read does not cover a later version of it", () => {
  const at = (sha: string) => stopMatches([{ path: migration, patch: null, sha }], new Set());
  expect(unallowed(at("1".repeat(40)), at("1".repeat(40)))).toEqual([]);
  expect(unallowed(at("2".repeat(40)), at("1".repeat(40)))).toHaveLength(1);
});

test("an Allow for too many files to read does not cover a later commit", () => {
  expect(unallowed([tooManyFiles("a".repeat(40))], [tooManyFiles("a".repeat(40))])).toEqual([]);
  expect(unallowed([tooManyFiles("b".repeat(40))], [tooManyFiles("a".repeat(40))])).toHaveLength(1);
});

test.each([
  ["into the workflows", "docs/x.yml", workflow, ["access", "release"]],
  ["out of the workflows", workflow, "docs/x.yml", ["access", "release"]],
  ["into the migrations", "docs/x.sql", migration, ["data_deletion"]],
  ["between ordinary files", "src/a.ts", "src/b.ts", []],
])("a file moved %s without edits", (_name, previousPath, path, expected) => {
  const found = stopMatches([{ path, previousPath, patch: "" }], new Set()).map((match) => match.stop);
  expect(found.sort()).toEqual(expected);
});

test.each([
  [
    "a push trigger added to release.yml",
    ".github/workflows/release.yml",
    added("on:", "  push:", "    branches: [main]"),
  ],
  ["setup-production.yml", ".github/workflows/setup-production.yml", added("name: Set up")],
  [
    "restore-database.yml in a template",
    "templates/app/.github/workflows/restore-database.yml",
    added("name: Restore"),
  ],
  ["a production Worker setting", "apps/api/wrangler.production.jsonc", added('"name": "x"')],
  ["a production Worker setting in a template", "templates/app/apps/web/wrangler.production.jsonc", added('"a": 1')],
  ["a production workflow that could not be read", ".github/workflows/release.yml", null],
  ["a production workflow that was only changed", ".github/workflows/release.yml", "@@ -1 +1 @@\n-a: 1\n+a: 2"],
])("a change to %s is stopped as a release", (_name, path, patch) => {
  expect(stops(path, patch)).toContain("release");
});

test("other workflows and Worker settings are not stopped by the production file rule", () => {
  expect(stops(".github/workflows/ci.yml", added("name: CI"))).toEqual([]);
  expect(stops("apps/api/wrangler.jsonc", added('"name": "x"'))).toEqual([]);
  expect(stops("docs/release.yml", added("a: 1"))).toEqual([]);
});
