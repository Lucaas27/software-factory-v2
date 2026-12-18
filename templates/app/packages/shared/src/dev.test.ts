import { expect, test } from "vitest";
import { itemsForState } from "./dev.ts";

test("jump-to-state gives empty, few and many item lists", () => {
  expect(itemsForState("empty")).toEqual([]);
  expect(itemsForState("few")).toHaveLength(3);
  expect(itemsForState("many")).toHaveLength(50);
});

test("generated items are valid and stable", () => {
  expect(itemsForState("many")[0]).toEqual(itemsForState("many")[0]);
  expect(itemsForState("many")[0].title.length).toBeGreaterThan(0);
});
