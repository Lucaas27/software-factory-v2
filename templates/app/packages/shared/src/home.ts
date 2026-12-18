import type { SampleItem } from "./sample.ts";

export type HomeRow = { id: string; title: string; note: string | undefined };

export function homeRows(items: SampleItem[]): HomeRow[] {
  return items.map((item) => ({ id: item.id, title: item.title.trim(), note: item.note }));
}

export function countLabel(count: number): string {
  if (count === 0) return "No items";
  return count === 1 ? "1 item" : `${count} items`;
}
