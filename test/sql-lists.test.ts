import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { literals, placeholders } from "../src/storage/sql.ts";

test("placeholders gives one mark per value and an empty list for none", () => {
  expect(placeholders(["a", "b", "c"])).toBe("?, ?, ?");
  expect(placeholders([])).toBe("");

  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (id TEXT); INSERT INTO t VALUES ('a'), ('b'), ('c')");
  expect(
    db.prepare(`SELECT id FROM t WHERE id IN (${placeholders(["a", "c"])}) ORDER BY id`).all(...["a", "c"]),
  ).toEqual([{ id: "a" }, { id: "c" }]);
  expect(db.prepare(`SELECT id FROM t WHERE id IN (${placeholders([])})`).all()).toEqual([]);
});

test("literals quotes plain state names and refuses anything else", () => {
  expect(literals(["done", "in_review"])).toBe("'done', 'in_review'");
  expect(() => literals(["done'; DROP TABLE jobs; --"])).toThrow("Not a plain name");
});
