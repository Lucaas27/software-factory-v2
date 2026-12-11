// Notices pull requests a person merged on GitHub, so the jobs waiting for them can start.

type MergeStore = {
  unmergedDependencies(): { jobId: string; generation: number; owner: string; name: string; number: number }[];
  markMerged(jobId: string, generation: number): void;
  markClosed(jobId: string, generation: number, closed: boolean): void;
};

export type MergeChecker = {
  pullState(owner: string, name: string, number: number): Promise<"open" | "merged" | "closed">;
};

export async function markMergedDependencies(store: MergeStore, checker: MergeChecker): Promise<void> {
  for (const item of store.unmergedDependencies()) {
    try {
      const state = await checker.pullState(item.owner, item.name, item.number);

      if (state === "merged") {
        store.markMerged(item.jobId, item.generation);
      } else {
        store.markClosed(item.jobId, item.generation, state === "closed");
      }
    } catch {
      // One unreadable pull request must not hold up the others; it is asked about again on the next round.
      console.error(`Could not check pull request #${item.number} of ${item.owner}/${item.name}`);
    }
  }
}
