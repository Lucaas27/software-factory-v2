import { githubReleases } from "../releases/github.ts";
import { parseSecretKey } from "../secrets/crypto.ts";
import { ClaimStore } from "../storage/claims.ts";
import { JobStore } from "../storage/jobs.ts";
import { StorageMaintenance } from "../storage/maintenance.ts";
import { TokenStore } from "../storage/tokens.ts";
import { markMergedDependencies, type MergeChecker } from "./merge-watch.ts";

const maintenanceKey = Symbol.for("software-factory.claim-maintenance");
const intervalMs = 30_000;
// Pull requests nothing waits for are only checked for conflicts, so every tenth round (five minutes) is enough.
const fullCheckEvery = 10;
// Old job detail is dropped and the file compacted at start and then every six hours.
const tidyEveryMs = 6 * 60 * 60 * 1_000;

type Maintenance = {
  databasePath: string;
  stop: () => void;
};

/** Start once per process after the server runtime is initialized. */
export function startClaimMaintenance(databasePath: string, mergeChecker?: () => MergeChecker | null): Maintenance {
  const state = globalThis as typeof globalThis & { [maintenanceKey]?: Maintenance };
  const existing = state[maintenanceKey];

  if (existing) {
    if (existing.databasePath !== databasePath) {
      throw new Error("Claim maintenance already uses a different database");
    }

    return existing;
  }

  const claims = new ClaimStore(databasePath);
  const jobs = new JobStore(databasePath);
  const storage = new StorageMaintenance(databasePath);
  let tokens: TokenStore | undefined;
  // The publish token that opened the pull request also reads whether it was merged. Without one, nothing is asked.
  const checker = mergeChecker ?? (() => {
    tokens ??= new TokenStore(databasePath, { secretKey: parseSecretKey(process.env.FACTORY_SECRET_KEY) });
    const token = tokens.read("github_publish");
    return token ? githubReleases({ token }) : null;
  });
  let checking = false;
  let round = 0;
  const checkMerges = async () => {
    if (checking) {
      return;
    }

    checking = true;

    try {
      const current = checker();

      if (current) {
        await markMergedDependencies(jobs, current, { everything: round++ % fullCheckEvery === 0 });
      }
    } catch {
      console.error("Merge check maintenance failed");
    } finally {
      checking = false;
    }
  };
  const close = () => {
    tokens?.close();
    storage.close();
    jobs.close();
    claims.close();
  };
  const sweep = () => {
    try {
      claims.recoverExpired();
    } catch {
      console.error("Expired claim maintenance failed");
    }

    void checkMerges();
  };

  const tidy = () => {
    try {
      const trimmed = storage.pruneFinishedJobs();
      const compacted = storage.compactIfWasteful();
      storage.checkpoint();

      if (trimmed > 0 || compacted) {
        console.log(`[storage] trimmed ${trimmed} old job${trimmed === 1 ? "" : "s"}${compacted ? ", compacted the file" : ""}`);
      }
    } catch {
      console.error("Storage maintenance failed");
    }
  };

  let timer: ReturnType<typeof setInterval>;
  let tidyTimer: ReturnType<typeof setInterval>;

  try {
    timer = setInterval(sweep, intervalMs);
    timer.unref();
    tidyTimer = setInterval(tidy, tidyEveryMs);
    tidyTimer.unref();
  } catch (error) {
    close();
    throw error;
  }

  const maintenance: Maintenance = {
    databasePath,
    stop: () => {
      if (state[maintenanceKey] === maintenance) {
        delete state[maintenanceKey];
        clearInterval(timer);
        clearInterval(tidyTimer);
        close();
      }
    },
  };
  state[maintenanceKey] = maintenance;
  sweep();
  tidy();
  return maintenance;
}
