// Notices pull requests a person merged on GitHub, so the jobs waiting for them can start.

type MergeStore = {
  unmergedDependencies(): { jobId: string; generation: number; owner: string; name: string; number: number }[];
  markMerged(jobId: string, generation: number): void;
};

export type MergeChecker = { merged(owner: string, name: string, number: number): Promise<boolean> };

export async function markMergedDependencies(store: MergeStore, checker: MergeChecker): Promise<void> {
  for (const item of store.unmergedDependencies()) {
    try {
      if (await checker.merged(item.owner, item.name, item.number)) {
        store.markMerged(item.jobId, item.generation);
      }
    } catch {
      // One unreadable pull request must not hold up the others; it is asked about again on the next round.
      console.error(`Could not check pull request #${item.number} of ${item.owner}/${item.name}`);
    }
  }
}
