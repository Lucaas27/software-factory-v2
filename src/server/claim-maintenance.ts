import { githubReleases } from "../releases/github.ts";
import { parseSecretKey } from "../secrets/crypto.ts";
import { ClaimStore } from "../storage/claims.ts";
import { JobStore } from "../storage/jobs.ts";
import { TokenStore } from "../storage/tokens.ts";
import { markMergedDependencies, type MergeChecker } from "./merge-watch.ts";

const maintenanceKey = Symbol.for("software-factory.claim-maintenance");
const intervalMs = 30_000;
// Pull requests nothing waits for are only checked for conflicts, so every tenth round (five minutes) is enough.
const fullCheckEvery = 10;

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

  let timer: ReturnType<typeof setInterval>;

  try {
    timer = setInterval(sweep, intervalMs);
    timer.unref();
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
        close();
      }
    },
  };
  state[maintenanceKey] = maintenance;
  sweep();
  return maintenance;
}
