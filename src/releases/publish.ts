import type { Release, ReleaseCandidate, ReleaseStore } from "../storage/releases.ts";
import { bumpFor, nextVersion, releaseNotes } from "./plan.ts";

export type ReleaseHost = {
  merged(owner: string, name: string, number: number): Promise<boolean>;
  create(
    owner: string,
    name: string,
    input: { tag: string; target: string; title: string; notes: string },
  ): Promise<string | null>;
};

export class NothingToReleaseError extends Error {
  constructor() {
    super("Nothing to release: no merged feature or fix since the last release.");
  }
}

/** The jobs a release would include: the ones the factory merged, and the others only if the host says they merged. */
export async function confirmedCandidates(
  host: Pick<ReleaseHost, "merged">,
  repository: { owner: string; name: string },
  candidates: readonly ReleaseCandidate[],
): Promise<ReleaseCandidate[]> {
  const confirmed: ReleaseCandidate[] = [];

  for (const candidate of candidates) {
    if (candidate.merged || (await host.merged(repository.owner, repository.name, candidate.pullRequestNumber!))) {
      confirmed.push(candidate);
    }
  }

  return confirmed;
}

/**
 * Cut the next release: the version follows the merged jobs, the host creates the release and its tag, and the jobs are
 * recorded so no later release includes them. Throws NothingToReleaseError when no job makes a version.
 */
export async function publishRelease(input: {
  releases: Pick<ReleaseStore, "candidates" | "last" | "record">;
  host: ReleaseHost;
  repository: { id: string; owner: string; name: string; defaultBranch: string };
  major?: boolean;
  now?: Date;
}): Promise<{ release: Release; jobs: number }> {
  const { releases, host, repository } = input;
  const confirmed = await confirmedCandidates(host, repository, releases.candidates(repository.id));
  const bump = input.major && confirmed.length ? "major" : bumpFor(confirmed);

  if (!bump) {
    throw new NothingToReleaseError();
  }

  const version = nextVersion(releases.last(repository.id)?.version ?? null, bump);
  const notes = releaseNotes(version, input.now ?? new Date(), confirmed);
  const url = await host.create(repository.owner, repository.name, {
    tag: `v${version}`,
    target: repository.defaultBranch,
    title: `v${version}`,
    notes,
  });
  const release = releases.record({
    repositoryId: repository.id,
    version,
    notes,
    url,
    jobIds: confirmed.map((item) => item.jobId),
  });

  return { release, jobs: confirmed.length };
}
