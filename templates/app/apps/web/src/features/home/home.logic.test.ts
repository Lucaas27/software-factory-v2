import type { SampleItem } from "@app/shared";
import { expect, test } from "vitest";
import { countLabel, homeRows } from "./home.logic";

const items: SampleItem[] = [
  { id: "a", title: "  Alpha ", note: "first" },
  { id: "b", title: "Beta" },
];

test("rows keep order, trim titles and carry the note", () => {
  expect(homeRows(items)).toEqual([
    { id: "a", title: "Alpha", note: "first" },
    { id: "b", title: "Beta", note: undefined },
  ]);
});

test("count label uses the singular for one item", () => {
  expect(countLabel(0)).toBe("No items");
  expect(countLabel(1)).toBe("1 item");
  expect(countLabel(3)).toBe("3 items");
});
