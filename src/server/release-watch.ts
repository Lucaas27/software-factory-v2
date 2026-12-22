import { appConfigPath, configBundleId } from "../releases/bundle-id.ts";
import { CloudflareReadError } from "../releases/cloudflare-read.ts";
import type { StagingFailure } from "../releases/commits.ts";
import { ExpoReadError } from "../releases/expo-read.ts";
import { ReleasePublishError } from "../releases/github.ts";
import { lastReleaseMarker, type ReleaseMarker } from "../releases/marker.ts";
import { SlackApiError } from "../slack/client.ts";
import type { AppRepository, StagingLinks } from "../storage/app-releases.ts";

// Tells Slack what each merge to an app repository did on the phone. A commit is announced once, oldest first, as soon
// as the staging workflow has left its marker or, failing that, once it is 75 minutes old. A repository's last
// announced commit is its place in the list, so a commit that cannot be announced yet holds back the ones after it.

// Longer than the staging workflow's 60-minute job limit, so a slow run is not reported as missing.
const waitMs = 75 * 60_000;

export type ReleaseCommit = { sha: string; title: string; committedAt: number };
export type RepoComment = { id?: number; author: string; bot?: boolean; body: string };

/** What Slack is told about one commit. `noResult` is a commit no staging run reported on. */
export type Release = {
  sha: string;
  title: string;
  kind: "update" | "build" | "none";
  ok: boolean;
  preview?: string;
  reason?: string;
  noResult?: boolean;
  /** The phone steps still to do; the web app and the API were released. */
  waiting?: ReleaseMarker["waiting"];
  /** The app's own bundle ID, read from its config, for the phone steps. */
  bundleId?: string;
  /** The step that failed and its last lines, when GitHub could tell. */
  failure?: StagingFailure;
};

export type ReleaseWatchDeps = {
  store: {
    appRepositories(): AppRepository[];
    markReleased(id: string, sha: string): void;
    markOk(id: string, sha: string, at: string): void;
    markFailed(id: string, at: string): void;
    setStagingLinks(id: string, links: StagingLinks): void;
  };
  github: {
    commitsSince(owner: string, name: string, branch: string, since: string | null): Promise<ReleaseCommit[]>;
    comments(owner: string, name: string, sha: string): Promise<RepoComment[]>;
    file?(owner: string, name: string, path: string, sha: string): Promise<string>;
    stagingFailure?(owner: string, name: string, sha: string): Promise<StagingFailure | null>;
  };
  announce(repository: AppRepository, release: Release): Promise<void>;
  now?: () => number;
};

/** Only words that carry no token or body: GitHub's status words, Slack's error code, or the error's name. */
export function cause(error: unknown): string {
  if (error instanceof SlackApiError) {
    return `Slack answered ${error.code}`;
  }

  // These carry fixed sentences that never hold a token or an address.
  return error instanceof ReleasePublishError || error instanceof CloudflareReadError || error instanceof ExpoReadError
    ? error.message
    : error instanceof Error
      ? error.name
      : "unknown error";
}

export async function watchReleases(deps: ReleaseWatchDeps): Promise<void> {
  const now = deps.now ?? Date.now;

  for (const repository of deps.store.appRepositories()) {
    try {
      await watchRepository(deps, repository, now);
    } catch (error) {
      // One repository's trouble (GitHub, Slack) must not hold up the others; it is tried again next round.
      console.error(`[release] could not follow ${repository.owner}/${repository.name}: ${cause(error)}`);
    }
  }
}

async function watchRepository(deps: ReleaseWatchDeps, repository: AppRepository, now: () => number): Promise<void> {
  const { owner, name, defaultBranch } = repository;
  const commits = await deps.github.commitsSince(owner, name, defaultBranch, repository.releasedSha);
  // Each outcome in a batch gets its own millisecond, so the later commit is the later outcome.
  let order = 0;

  for (const commit of commits) {
    const marker = lastReleaseMarker(await deps.github.comments(owner, name, commit.sha));

    if (!marker && now() - commit.committedAt < waitMs) {
      // Its staging run may still be going; the commits after it wait their turn.
      return;
    }

    const release: Release = marker
      ? {
          sha: commit.sha,
          title: commit.title,
          kind: marker.kind,
          ok: marker.ok,
          ...(marker.preview ? { preview: marker.preview } : {}),
          ...(marker.reason ? { reason: marker.reason } : {}),
          ...(marker.waiting?.length ? { waiting: marker.waiting } : {}),
        }
      : { sha: commit.sha, title: commit.title, kind: "none", ok: false, noResult: true };

    if (release.waiting && deps.github.file) {
      const id = await deps.github
        .file(owner, name, appConfigPath, commit.sha)
        .then(configBundleId)
        // Without it the message works the ID out from the name, as it did before.
        .catch(() => null);

      if (id) {
        release.bundleId = id;
      }
    }

    if (marker && !release.ok && !release.waiting && deps.github.stagingFailure) {
      // Without it the message still gives the marker's reason.
      const failure = await deps.github.stagingFailure(owner, name, commit.sha).catch(() => null);

      if (failure) {
        release.failure = failure;
      }
    }

    // Marked only once Slack has taken it, so a failed post is tried again.
    await deps.announce(repository, release);

    // The look message links where staging is; a run that published neither leaves the last addresses.
    if (marker?.preview || marker?.phonePreview) {
      deps.store.setStagingLinks(repository.id, {
        ...(marker.preview ? { web: marker.preview } : {}),
        ...(marker.phonePreview ? { phone: marker.phonePreview } : {}),
      });
    }

    // What the production proposal reads: the announce time counts, not the commit's own.
    const stamp = new Date(now() + order++).toISOString();

    if (release.ok) {
      deps.store.markOk(repository.id, commit.sha, stamp);
    } else if (!release.waiting) {
      // Waiting only for the phone steps is not a failure, but not a candidate either: a phone app with no phone
      // build is not ready for production.
      deps.store.markFailed(repository.id, stamp);
    }

    deps.store.markReleased(repository.id, commit.sha);
  }
}
