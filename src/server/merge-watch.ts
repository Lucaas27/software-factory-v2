// Follows the pull requests the factory opened: notices a merge, so waiting jobs can start, a close, so they can be
// told, and conflicts, so a person can ask for them to be fixed.

import type { MergeStep } from "../delivery/providers.ts";
import type { PullState } from "../releases/github.ts";

type Watched = { jobId: string; generation: number; owner: string; name: string; number: number };

type MergeStore = {
  unmergedDependencies(): Watched[];
  openPullRequests(): Watched[];
  markMerged(jobId: string, generation: number): void;
  markClosed(jobId: string, generation: number, closed: boolean): void;
  markConflicting(jobId: string, generation: number, conflicting: boolean): void;
};

export type MergeChecker = {
  pullState(owner: string, name: string, number: number): Promise<PullState>;
  deleteMergedBranch?(owner: string, name: string, number: number): Promise<void>;
  tryMerge?(
    owner: string,
    name: string,
    pull: { number: number; headSha: string; title: string; allowNoChecks?: boolean; allowFailedChecks?: boolean },
    stillWanted: () => boolean,
  ): Promise<MergeStep>;
};

/** `everything` also looks at pull requests no job is waiting for, which is done less often. */
export async function markMergedDependencies(
  store: MergeStore,
  checker: MergeChecker,
  options: { everything?: boolean } = {},
): Promise<void> {
  for (const item of options.everything ? store.openPullRequests() : store.unmergedDependencies()) {
    try {
      const state = await checker.pullState(item.owner, item.name, item.number);

      if (state === "merged") {
        store.markMerged(item.jobId, item.generation);
        await checker.deleteMergedBranch?.(item.owner, item.name, item.number).catch(() => {
          console.error(`Could not delete the branch of merged pull request #${item.number}`);
        });
        continue;
      }

      store.markClosed(item.jobId, item.generation, state === "closed");

      if (state !== "checking") {
        store.markConflicting(item.jobId, item.generation, state === "conflicting");
      }
    } catch {
      // One unreadable pull request must not hold up the others; it is asked about again on the next round.
      console.error(`Could not check pull request #${item.number} of ${item.owner}/${item.name}`);
    }
  }
}
