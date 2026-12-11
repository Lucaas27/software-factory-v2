import type { Repository } from "../repositories/model.ts";
import type { AuditRecord } from "../storage/audit.ts";
import type { ReleaseStore } from "../storage/releases.ts";
import { ReleaseConflictError } from "../storage/releases.ts";
import { ReleasePublishError } from "./github.ts";
import { NothingToReleaseError, publishRelease, type ReleaseHost } from "./publish.ts";

/** A finished job that no release includes yet is released once it has waited this long. */
export const weeklyAfterMs = 7 * 24 * 60 * 60 * 1_000;
/** A repository whose release failed is left alone this long, so a tag that already exists does not fail every round. */
export const retryAfterFailureMs = 6 * 60 * 60 * 1_000;

export type AutomaticRelease = {
  repositoryId: string;
  outcome: "released" | "failed";
  reason: "goal" | "week";
  version?: string;
  error?: string;
};

type Dependencies = {
  repositories: { autoReleasing(): Repository[] };
  releases: Pick<ReleaseStore, "candidates" | "last" | "record" | "waitingSince" | "finishedGoalAmong">;
  audit?: { record(entry: AuditRecord): void };
  // Null when no GitHub publish token is set: nothing is attempted.
  publisher: ReleaseHost | null;
  now?: number;
  // When each repository last failed, kept between rounds by the caller.
  failures: Map<string, number>;
};

/**
 * Release the repositories that opted in, after a goal's jobs are all done and when something has waited a week.
 * Which pull requests merged is checked with the host, so a job whose pull request is still open is left out.
 */
export async function releaseAutomatically(deps: Dependencies): Promise<AutomaticRelease[]> {
  const now = deps.now ?? Date.now();
  const results: AutomaticRelease[] = [];

  if (!deps.publisher) {
    return results;
  }

  for (const repository of deps.repositories.autoReleasing()) {
    if (
      repository.provider !== "github" ||
      now - (deps.failures.get(repository.id) ?? -Infinity) < retryAfterFailureMs
    ) {
      continue;
    }

    const ids = deps.releases.candidates(repository.id).map((candidate) => candidate.jobId);
    const waiting = deps.releases.waitingSince(ids);
    const reason = deps.releases.finishedGoalAmong(ids)
      ? "goal"
      : waiting !== null && now - waiting >= weeklyAfterMs
        ? "week"
        : null;

    if (!reason) {
      continue;
    }

    try {
      const { release, jobs } = await publishRelease({
        releases: deps.releases,
        host: deps.publisher,
        repository,
        now: new Date(now),
      });
      deps.audit?.record({
        action: "release.automatic",
        actor: "factory",
        summary:
          `Released v${release.version} of ${repository.owner}/${repository.name} with ${jobs} job` +
          `${jobs === 1 ? "" : "s"} ${reason === "goal" ? "after a finished goal" : "after a week"}`,
        repositoryId: repository.id,
      });
      results.push({ repositoryId: repository.id, outcome: "released", reason, version: release.version });
    } catch (error) {
      if (error instanceof NothingToReleaseError) {
        continue;
      }

      deps.failures.set(repository.id, now);
      results.push({
        repositoryId: repository.id,
        outcome: "failed",
        reason,
        error:
          error instanceof ReleasePublishError || error instanceof ReleaseConflictError
            ? error.message
            : "The release failed.",
      });
    }
  }

  return results;
}
