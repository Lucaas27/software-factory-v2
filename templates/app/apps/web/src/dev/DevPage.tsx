import { type DevState, devStates, itemsForState } from "@app/shared/dev";
import { useMemo, useState } from "react";
import { HomeScreen } from "../features/home/home.screen";
import { devPageEnabled } from "./dev-enabled";

export { devPageEnabled };

// Jump-to-state: shows Home with fake data for each state. Production builds do not contain this
// file (App.tsx imports it only outside production); the check below is a second guard.
export default function DevPage({ mode = import.meta.env.MODE }: { mode?: string }) {
  const [state, setState] = useState<DevState | undefined>(undefined);
  const items = useMemo(() => (state ? itemsForState(state) : undefined), [state]);
  if (!devPageEnabled(mode)) return null;
  return (
    <div data-testid="developer-page">
      <nav style={{ padding: 16 }}>
        <h1 style={{ fontSize: 20 }}>Developer</h1>
        {devStates.map((s) => (
          <button key={s} type="button" onClick={() => setState(s)} style={{ marginRight: 12 }}>
            Home: {s}
          </button>
        ))}
      </nav>
      <HomeScreen items={items} />
    </div>
  );
}
