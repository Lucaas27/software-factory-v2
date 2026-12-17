// Merges the pull requests of jobs in auto-merge mode once their checks pass. The worker only opens them, so a job
// does not hold a place while the checks run.

import { pullRequestTitle } from "../delivery/conventional.ts";
import { ProviderError } from "../delivery/providers.ts";
import type { PendingMerge } from "../storage/jobs.ts";
import type { MergeChecker } from "./merge-watch.ts";

// How long an approved pull request waits for checks to appear before it is taken to have none.
const checksAppearMs = 5 * 60_000;

// How many times a branch that reads unstable after every check passed is looked at again before giving up.
const maxUnstableReads = 6;

type PendingStore = {
  pendingMerges(): PendingMerge[];
  mergeIsPending(jobId: string, generation: number): boolean;
  markMerged(jobId: string, generation: number, detail: string): void;
  giveUpMerge(jobId: string, generation: number, reason: string, conflicting?: boolean): void;
};

export type MergeOutcome = { merged: boolean; reason?: string };

/** One look at each waiting pull request. Without a merger (no token) they wait until their deadline. */
export async function mergePendingPullRequests(
  store: PendingStore,
  merger: Pick<MergeChecker, "tryMerge" | "deleteMergedBranch"> | null,
  options: {
    now?: () => number;
    unstable?: Map<string, number>;
    onOutcome?: (item: PendingMerge, outcome: MergeOutcome) => void;
  } = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const unstable = options.unstable ?? new Map<string, number>();

  for (const item of store.pendingMerges()) {
    const key = `${item.jobId}:${item.generation}`;
    const expired = () => now() >= item.until;
    const giveUp = (reason: string, conflicting = false) => {
      unstable.delete(key);
      store.giveUpMerge(item.jobId, item.generation, reason, conflicting);
      options.onOutcome?.(item, { merged: false, reason });
    };

    try {
      if (!merger?.tryMerge) {
        if (expired()) {
          giveUp("The factory has no GitHub token to merge it with.");
        }
        continue;
      }

      const step = await merger.tryMerge(
        item.owner,
        item.name,
        {
          number: item.number,
          headSha: item.headSha,
          title: pullRequestTitle(item),
          ...(item.unchecked ? { allowNoChecks: true, allowedFailures: item.unchecked } : {}),
          // The person approved it, so a repository without checks is not held for ones that will never come.
          ...(item.approved && now() - item.deliveredAt >= checksAppearMs ? { allowNoChecks: true } : {}),
        },
        () => store.mergeIsPending(item.jobId, item.generation),
      );

      // Sent back or stopped while GitHub was asked: leave the delivery as it is.
      if (!("merged" in step && step.merged) && !store.mergeIsPending(item.jobId, item.generation)) {
        continue;
      }

      if ("waiting" in step) {
        const reads = step.unstable ? (unstable.get(key) ?? 0) + 1 : 0;
        unstable.set(key, reads);

        if (reads >= maxUnstableReads) {
          giveUp("Checks passed, but GitHub says the branch is not ready to merge (unstable).");
        } else if (expired()) {
          giveUp(`${step.waiting} when the factory stopped waiting.`);
        }
      } else if (step.merged) {
        unstable.delete(key);
        store.markMerged(
          item.jobId,
          item.generation,
          item.unchecked
            ? "The pull request was merged without passing checks, as you said."
            : "Checks passed and the pull request was merged.",
        );
        options.onOutcome?.(item, { merged: true });
        // Tidying up: a branch left behind does not change what happened to the job.
        await merger.deleteMergedBranch?.(item.owner, item.name, item.number).catch(() => {
          console.error(`Could not delete the branch of merged pull request #${item.number}`);
        });
      } else {
        giveUp(step.reason, step.conflicting === true);
      }
    } catch (error) {
      console.error(`Could not merge pull request #${item.number} of ${item.owner}/${item.name}`);

      if (expired()) {
        giveUp(`${error instanceof ProviderError ? error.message : "an unexpected error"}.`);
      }
    }
  }
}
