import { ClaimStore } from "../storage/claims.ts";

const maintenanceKey = Symbol.for("software-factory.claim-maintenance");
const intervalMs = 30_000;

type Maintenance = {
  databasePath: string;
  stop: () => void;
};

/** Start once per process after the server runtime is initialized. */
export function startClaimMaintenance(databasePath: string): Maintenance {
  const state = globalThis as typeof globalThis & { [maintenanceKey]?: Maintenance };
  const existing = state[maintenanceKey];

  if (existing) {
    if (existing.databasePath !== databasePath) {
      throw new Error("Claim maintenance already uses a different database");
    }

    return existing;
  }

  const claims = new ClaimStore(databasePath);
  const sweep = () => {
    try {
      claims.recoverExpired();
    } catch {
      console.error("Expired claim maintenance failed");
    }
  };

  let timer: ReturnType<typeof setInterval>;

  try {
    timer = setInterval(sweep, intervalMs);
    timer.unref();
  } catch (error) {
    claims.close();
    throw error;
  }

  const maintenance: Maintenance = {
    databasePath,
    stop: () => {
      if (state[maintenanceKey] === maintenance) {
        delete state[maintenanceKey];
        clearInterval(timer);
        claims.close();
      }
    },
  };
  state[maintenanceKey] = maintenance;
  sweep();
  return maintenance;
}
