import { expect, test } from "vitest";
import { stopMatches, unallowed } from "../src/lead/stops.ts";

const workflow = ".github/workflows/a.yml";
const migration = "supabase/migrations/1.sql";
const added = (...lines: string[]) => ["@@ -1,0 +1,9 @@", ...lines.map((line) => `+${line}`)].join("\n");
const stops = (path: string, patch: string | null, known: string[] = []) =>
  stopMatches([{ path, patch }], new Set(known)).map((match) => match.stop);

test.each([
  ["a secret nobody used before", workflow, added(`key: ${"$"}{{ secrets.NEW_KEY }}`), ["access"]],
  ["production in a workflow", workflow, added("environment: production"), ["release"]],
  ["production in a deploy setting", "backend/wrangler.toml", added("[env.production]"), ["release"]],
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
