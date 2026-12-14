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
  // Which attempt left it.
  generation: number;
  // The pull request has commits this work lacks, and this work has commits that never reached the host.
  diverged?: boolean;
};

const fetchMs = 10 * 60 * 1000;

type Branch = { ref: string; generation: number };

/** The newest of the job's branches. Conflict fixes are left out: they belong to their pull request. */
async function newestIn(repository: string, jobId: string): Promise<Branch | undefined> {
  if (!(await exists(repository))) {
    return undefined;
  }

  const refs = await runGit(repository, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
  const pattern = new RegExp(`-${jobId.replace(/-/g, "").slice(0, 8)}(?:-(\\d+))?(?:-r(\\d+))?$`);
  let found: Branch | undefined;

  for (const ref of refs.split("\n")) {
    const match = pattern.exec(ref);
    const generation = match ? Number(match[2] ?? match[1] ?? 1) : 0;

    if (match && (!found || generation > found.generation)) {
      found = { ref, generation };
    }
  }

  return found;
}

function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return false;
      }

      throw error;
    },
  );
}

async function savedCommit(
  places: SavedWorkPlaces,
  jobId: string,
): Promise<{ commit: string; generation: number } | undefined> {
  const { repositoryPath, keptPath, mirrorPath } = places;
  const kept = keptPath ? await newestIn(keptPath, jobId) : undefined;

  if (!keptPath || !kept) {
    const own = await newestIn(repositoryPath, jobId);

    return (
      own && {
        commit: await runGit(repositoryPath, ["rev-parse", "--verify", `${own.ref}^{commit}`]),
        generation: own.generation,
      }
    );
  }

  const holding = `refs/factory/saved/${jobId}`;
  const fetch = (into: string, from: string, ref: string) =>
    runGit(into, ["fetch", "--quiet", "--no-tags", from, `+${ref}:${holding}`], { timeoutMs: fetchMs });

  if (mirrorPath) {
    await fetch(mirrorPath, keptPath, kept.ref);
    try {
      await fetch(repositoryPath, mirrorPath, holding);
    } finally {
      // The slot's later jobs are cloned from this copy, so nothing of this job stays in it.
      await runGit(mirrorPath, ["update-ref", "-d", holding]);
    }
  } else {
    await fetch(repositoryPath, keptPath, kept.ref);
  }

  return {
    commit: await runGit(repositoryPath, ["rev-parse", "--verify", `${holding}^{commit}`]),
    generation: kept.generation,
  };
}

/**
 * The work an earlier attempt at this job left, to start the next one from, or undefined when there is none. Work that
 * is there but cannot be read is an error, so it is never taken for missing and done again. `onto` is the default
 * branch, or with `mustContain` the head of the job's pull request.
 */
export async function resumeSavedWork(
  places: SavedWorkPlaces,
  jobId: string,
  onto: string,
  mustContain: boolean,
): Promise<SavedWork | undefined> {
  const found = await savedCommit(places, jobId);

  if (!found) {
    return undefined;
  }

  const { commit, generation } = found;
  const since = await runGit(places.repositoryPath, ["merge-base", commit, onto]);

  if (!mustContain || since === onto) {
    return { commit, since, generation };
  }

  const published = await runGit(places.repositoryPath, [
    "for-each-ref",
    "--contains",
    commit,
    "--format=%(refname)",
    "refs/remotes/origin",
  ]);

  // All of it is on the host already, so the pull request's branch is what to carry on from.
  return since === commit || published
    ? { commit: onto, since: onto, generation }
    : { commit, since, generation, diverged: true };
}
