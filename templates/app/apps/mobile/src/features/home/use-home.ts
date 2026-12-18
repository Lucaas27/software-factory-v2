import { countLabel, homeRows, type SampleItem, sampleItems } from "@app/shared";
import { type DevState, devStates, itemsForState } from "@app/shared/dev";
import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { devEnabled } from "../../dev/dev-enabled";

function itemsFor(state: string | undefined): SampleItem[] {
  // Jump-to-state only works where the developer screen does.
  if (devEnabled() && devStates.includes(state as DevState)) return itemsForState(state as DevState);
  return sampleItems();
}

// Data on the phone first: sample data, no network.
export function useHome() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  return useMemo(() => {
    const rows = homeRows(itemsFor(state));
    return { rows, countLabel: countLabel(rows.length) };
  }, [state]);
}
