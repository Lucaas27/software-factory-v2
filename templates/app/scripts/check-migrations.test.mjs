import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findMigrationProblems } from "./check-migrations.mjs";

const problems = (sql) => findMigrationProblems([{ path: "0002_x.sql", text: sql }]);

test("DROP TABLE on line 3 names the file and line", () => {
  const found = problems("-- one\n\nDROP TABLE x;\n");
  assert.equal(found.length, 1);
  assert.equal(`${found[0].path}:${found[0].line}`, "0002_x.sql:3");
});
test("rename, drop column, delete and update fail", () => {
  for (const sql of [
    "ALTER TABLE a RENAME TO b;",
    "ALTER TABLE a RENAME COLUMN c TO d;",
    "ALTER TABLE a DROP COLUMN c;",
    "DELETE FROM a;",
    "UPDATE a SET b = 1;",
    "DROP INDEX i;",
    "REPLACE INTO a VALUES (1);",
    "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END;",
    "CREATE TABLE a (b); DROP TABLE a",
    "INSERT OR REPLACE INTO a (id) VALUES ('1');",
    "INSERT OR ABORT INTO a (id) VALUES ('1');",
    "INSERT OR ROLLBACK INTO a (id) VALUES ('1');",
    "INSERT OR FAIL INTO a (id) VALUES ('1');",
    "INSERT INTO a (id) VALUES ('1') ON CONFLICT (id) DO UPDATE SET id = 2;",
    "insert into a (id) values ('1') on conflict do\n update set id = 2",
    "CREATE TABLE a ([x'] TEXT); DROP TABLE b; CREATE TABLE c ([y'] TEXT);",
    "CREATE TABLE a (`x'` TEXT); DROP TABLE b; CREATE TABLE c (`y'` TEXT);",
  ]) {
    assert.ok(problems(sql).length >= 1, sql);
  }
});
test("adding tables, columns, indexes and seed rows passes", () => {
  for (const sql of [
    "CREATE TABLE a (id TEXT PRIMARY KEY);",
    "create table if not exists a (id text)",
    "ALTER TABLE a ADD COLUMN c TEXT;",
    "alter table a add column c text default 'x'",
    "CREATE INDEX i ON a (id);",
    "CREATE UNIQUE INDEX i ON a (id);",
    "INSERT INTO a (id) VALUES ('1');",
    "INSERT OR IGNORE INTO a (id) VALUES ('1');",
    "INSERT INTO a (id) VALUES ('DO UPDATE');",
    "INSERT INTO a (id) VALUES (1) ON CONFLICT DO NOTHING;",
    "CREATE TABLE a ([it's] TEXT);",
    "CREATE TABLE a (`it's` TEXT);",
    "ALTER TABLE a ADD COLUMN [it's; x] TEXT;",
    "  \n\n",
  ]) {
    assert.deepEqual(problems(sql), [], sql);
  }
});
test("comments and string literals are ignored", () => {
  const sql = [
    "-- DROP TABLE x;",
    "/* DELETE FROM a;",
    "UPDATE b; */",
    "CREATE TABLE a (n TEXT DEFAULT 'DROP; TABLE');",
    "INSERT INTO a (n) VALUES ('it''s; DELETE FROM a');",
    'ALTER TABLE a ADD COLUMN "drop; x" TEXT; -- done',
  ].join("\n");
  assert.deepEqual(problems(sql), []);
});
test("a comment between words does not hide a forbidden statement", () => {
  assert.equal(problems("DROP /* x */ TABLE a;").length, 1);
  assert.equal(problems("/* c */ DELETE FROM a;").length, 1);
});
test("each bad statement in a multi-statement file is reported with its own line", () => {
  const found = problems("CREATE TABLE a (b);\nDROP TABLE a;\n\nUPDATE a SET b = 1;\n");
  assert.deepEqual(
    found.map((p) => p.line),
    [2, 4],
  );
});
test("CRLF files report the right line", () => {
  const found = problems("CREATE TABLE a (b);\r\n\r\nDROP TABLE a;\r\n");
  assert.deepEqual(
    found.map((p) => p.line),
    [3],
  );
});
test("an unterminated string or comment is a problem", () => {
  assert.equal(problems("INSERT INTO a VALUES ('x);").length, 1);
  assert.equal(problems("CREATE TABLE a (b); /* never closed").length, 1);
});

const script = fileURLToPath(new URL("./check-migrations.mjs", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

test("the real migrations pass", () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});
test("the command exits 1 and prints file:line", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  writeFileSync(join(dir, "0001_ok.sql"), "CREATE TABLE a (b);\n");
  writeFileSync(join(dir, "0002_x.sql"), "-- note\n\nDROP TABLE a;\n");
  const result = run(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /0002_x\.sql:3: DROP TABLE a/);
  // It must not promise a later release can remove it: every migration file is checked, every time.
  assert.match(result.stderr, /not supported for now; ask the owner/);
  assert.doesNotMatch(result.stderr, /later release/);
});
test("files ending in .SQL are checked too", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  writeFileSync(join(dir, "0001_X.SQL"), "DROP TABLE a;\n");
  assert.equal(run(dir).status, 1);
});
test("a missing directory fails", () => {
  assert.equal(run(join(tmpdir(), "no-such-migrations-dir")).status, 1);
});
