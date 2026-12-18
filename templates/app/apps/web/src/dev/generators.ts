import type { SampleItem } from "@app/shared";

export type DevState = "empty" | "few" | "many";
export const devStates: DevState[] = ["empty", "few", "many"];

// Deterministic fake items, so a screenshot or a Playwright run looks the same every time.
export function fakeItems(count: number): SampleItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `fake-${i + 1}`,
    title: `Fake item ${i + 1}`,
    note: i % 2 === 0 ? `Note for item ${i + 1}` : undefined,
  }));
}

export function itemsForState(state: DevState): SampleItem[] {
  return fakeItems({ empty: 0, few: 3, many: 50 }[state]);
}
