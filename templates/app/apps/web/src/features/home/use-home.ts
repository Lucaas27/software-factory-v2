import { type SampleItem, sampleItems } from "@app/shared";
import { useMemo } from "react";
import { countLabel, homeRows } from "./home.logic";

// Data on the page first: sample data, no network. The dev page passes fake items instead.
export function useHome(items: SampleItem[] = sampleItems()) {
  return useMemo(() => {
    const rows = homeRows(items);
    return { rows, countLabel: countLabel(rows.length) };
  }, [items]);
}
