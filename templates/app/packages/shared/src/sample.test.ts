import { describe, expect, it } from "vitest";
import { SampleItem, sampleItems } from "./sample.ts";

describe("sampleItems", () => {
  it("returns at least three items that all match the SampleItem schema", () => {
    const items = sampleItems();
    expect(items.length).toBeGreaterThanOrEqual(3);
    for (const item of items) {
      expect(SampleItem.safeParse(item).success).toBe(true);
    }
  });

  it("gives every item its own id", () => {
    const ids = sampleItems().map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("rejects an item without a title", () => {
    expect(SampleItem.safeParse({ id: "x", title: "" }).success).toBe(false);
  });
});
