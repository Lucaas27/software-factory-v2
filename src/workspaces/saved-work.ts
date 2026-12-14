import { stat } from "node:fs/promises";
import { runGit } from "./local.ts";

/** Where an earlier attempt's work can be found: the agent's checkout, and what the factory kept after wiping it. */
export type SavedWorkPlaces = {
  repositoryPath: string;
  // The factory's copy of the repository. Kept branches reach the agent's checkout through it.
  mirrorPath?: string;
  // The bare repository the factory keeps each job's branch in.
  keptPath?: string;
};

export type SavedWork = {
  commit: string;
  // Everything after this commit is the job's own work.
  since: string;
};

const fetchMs = 10 * 60 * 1000;

/** The newest of the job's branches. Conflict fixes are left out: they belong to their pull request. */
function newest(refs: string, jobId: string): string | undefined {
  const pattern = new RegExp(`-${jobId.replace(/-/g, "").slice(0, 8)}(?:-(\\d+))?(?:-r(\\d+))?$`);
  let found: { ref: string; generation: number } | undefined;

  for (const ref of refs.split("\n")) {
    const match = pattern.exec(ref);
    const generation = match ? Number(match[2] ?? match[1] ?? 1) : 0;

    if (match && (!found || generation > found.generation)) {
      found = { ref, generation };
    }
  }

  return found?.ref;
}

async function newestIn(repository: string, jobId: string): Promise<string | undefined> {
  const refs = await runGit(repository, ["for-each-ref", "--format=%(refname)", "refs/heads"]).catch(() => "");

  return newest(refs, jobId);
}

async function savedCommit(places: SavedWorkPlaces, jobId: string): Promise<string | undefined> {
  const { repositoryPath, keptPath, mirrorPath } = places;
  const exists =
    keptPath &&
    (await stat(keptPath).then(
      () => true,
      () => false,
    ));
  const kept = exists ? await newestIn(keptPath, jobId) : undefined;

  if (!kept) {
    const own = await newestIn(repositoryPath, jobId);

    return own ? runGit(repositoryPath, ["rev-parse", "--verify", `${own}^{commit}`]) : undefined;
  }

  const holding = `refs/factory/saved/${jobId}`;
  let source = keptPath!;
  let ref = kept;

  if (mirrorPath) {
    await runGit(mirrorPath, ["fetch", "--quiet", "--no-tags", keptPath!, `+${kept}:${holding}`], {
      timeoutMs: fetchMs,
    });
    source = mirrorPath;
    ref = holding;
  }

  await runGit(repositoryPath, ["fetch", "--quiet", "--no-tags", source, `+${ref}:${holding}`], { timeoutMs: fetchMs });

  return runGit(repositoryPath, ["rev-parse", "--verify", `${holding}^{commit}`]);
}

/**
 * The work an earlier attempt at this job left, to start the next one from, or undefined when there is none that fits.
 * `onto` is the default branch, or with `mustContain` the head of the job's pull request: saved work that lacks those
 * commits is not used, so nothing pushed to the pull request since is lost.
 */
export async function resumeSavedWork(
  places: SavedWorkPlaces,
  jobId: string,
  onto: string,
  mustContain: boolean,
): Promise<SavedWork | undefined> {
  try {
    const commit = await savedCommit(places, jobId);

    if (!commit) {
      return undefined;
    }

    const since = await runGit(places.repositoryPath, ["merge-base", commit, onto]);

    return mustContain && since !== onto ? undefined : { commit, since };
  } catch {
    return undefined;
  }
}
