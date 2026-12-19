import { lastProductionMarker, type ProductionMarker, type ProductionStep } from "../releases/production-marker.ts";
import { productionNote, readableTime, type SlackText } from "../slack/messages.ts";
import { type AppProductionStore, type ProductionRelease, restoreIsSafe } from "../storage/app-production.ts";
import { cause, type RepoComment } from "./release-watch.ts";
import type { FinishedRelease } from "./store-submit.ts";

// Reads the `factory-production` markers the app's production workflows leave on a commit and tells Slack how each
// step went. Each result is posted first and recorded after, so a post Slack refuses leaves the state as it was and
// is tried again next round; once recorded, the item is no longer open, so it is never announced twice.

// Longer than the release workflow's 70-minute job limit, so a slow run is not reported as missing.
const waitMs = 75 * 60_000;
const noResult = (workflow: string) => `No result from the ${workflow} workflow; check it on GitHub.`;

type Repository = { id: string; owner: string; name: string };

export type ProductionWatchDeps = {
  production: Pick<AppProductionStore, "open" | "finish" | "finishRestore" | "markSetup" | "setAddresses">;
  repositories: { list(): Repository[] };
  github: { comments(owner: string, name: string, sha: string): Promise<RepoComment[]> };
  /** Makes the GitHub release `v<version>` at a commit. */
  releases: {
    create(
      owner: string,
      name: string,
      input: { tag: string; target: string; title: string; notes: string },
    ): Promise<string | null>;
  };
  /** Tells the owner. Throws when Slack does not take it. */
  post(message: SlackText): Promise<void>;
  /** What follows a recorded release, such as offering Submit to Apple. A failure here is only logged. */
  afterRelease?(release: FinishedRelease): Promise<void>;
  now?: () => number;
};

export async function watchProduction(deps: ProductionWatchDeps): Promise<void> {
  const now = (deps.now ?? Date.now)();
  const repositories = new Map(deps.repositories.list().map((repository) => [repository.id, repository]));
  const { releases, setups } = deps.production.open();

  // Each item has its own try: one repository GitHub cannot be read for must not hold up the others.
  for (const setup of setups) {
    const repository = repositories.get(setup.repositoryId);

    if (!repository || !setup.setupSha) {
      continue;
    }

    try {
      await watchSetup(deps, repository, setup.setupSha, setup.setupStartedAt, setup.setupAfter, now);
    } catch (error) {
      console.error(`[production] could not follow setup of ${repository.owner}/${repository.name}: ${cause(error)}`);
    }
  }

  for (const release of releases) {
    const repository = repositories.get(release.repositoryId);

    if (!repository) {
      continue;
    }

    try {
      if (release.restoreState === "restoring") {
        await watchRestore(deps, repository, release, now);
      } else if (release.state === "releasing") {
        await watchRelease(deps, repository, release, now);
      }
    } catch (error) {
      console.error(`[production] could not follow ${repository.owner}/${repository.name}: ${cause(error)}`);
    }
  }
}

async function markerOf(
  deps: ProductionWatchDeps,
  repository: Repository,
  sha: string,
  step: ProductionStep,
  after: number,
): Promise<ProductionMarker | null> {
  // Comments from before the tap belong to an earlier try on the same commit, so a retry does not read them.
  const comments = await deps.github.comments(repository.owner, repository.name, sha);
  const found = lastProductionMarker(
    comments.filter((comment) => (comment.id ?? 0) > after),
    step,
  );

  // Kept whatever the result was: the addresses are true of the app even when this run failed.
  if (found) {
    deps.production.setAddresses(
      repository.id,
      { apiUrl: found.apiUrl, webUrl: found.webUrl, databaseId: found.databaseId },
      new Date((deps.now ?? Date.now)()).toISOString(),
    );
  }

  return found;
}

/** Past 75 minutes with no marker. A marker that turns up later finds the item already failed, and is ignored. */
function overdue(since: string | null, now: number): boolean {
  const started = Date.parse(since ?? "");

  return !Number.isNaN(started) && now - started >= waitMs;
}

const name = (repository: Repository) => `${repository.owner}/${repository.name}`;

async function watchSetup(
  deps: ProductionWatchDeps,
  repository: Repository,
  sha: string,
  startedAt: string | null,
  setupAfter: number,
  now: number,
): Promise<void> {
  const marker = await markerOf(deps, repository, sha, "setup", setupAfter);

  if (marker?.ok) {
    // The proposal is posted again with Release by the Slack round, so nothing more needs saying.
    deps.production.markSetup(repository.id, true);

    return;
  }

  if (!marker && !overdue(startedAt, now)) {
    return;
  }

  const reason = marker ? (marker.reason ?? "Setup failed.") : noResult("setup");

  await deps.post(
    productionNote(
      "Setting up production failed.",
      [`Setting up production for ${repository.name} failed.`, reason, "Tap Set up production again to retry."],
      name(repository),
    ),
  );
  deps.production.markSetup(repository.id, false);
}

async function watchRestore(
  deps: ProductionWatchDeps,
  repository: Repository,
  release: ProductionRelease,
  now: number,
): Promise<void> {
  const marker = await markerOf(deps, repository, release.sha, "restore", release.restoreAfter);

  if (!marker && !overdue(release.restoreStartedAt, now)) {
    return;
  }

  if (marker?.ok) {
    const back = readableTime(marker.bookmarkAt ?? release.bookmarkAt);

    await deps.post(
      productionNote("The database is restored.", [
        back ? `The database is back to ${back}.` : "The database was restored.",
      ]),
    );
    deps.production.finishRestore(release.id, true);

    return;
  }

  const reason = marker ? (marker.reason ?? "The restore failed.") : noResult("restore-database");

  await deps.post(
    productionNote(
      "The database restore failed.",
      [`The database of ${repository.name} was not restored.`, reason],
      name(repository),
    ),
  );
  deps.production.finishRestore(release.id, false);
}

const kindWords = {
  update: "Phones get it as an update within minutes.",
  build: "Uploaded to App Store Connect.",
  none: "",
} as const;

async function watchRelease(
  deps: ProductionWatchDeps,
  repository: Repository,
  release: ProductionRelease,
  now: number,
): Promise<void> {
  const marker = await markerOf(deps, repository, release.sha, "release", 0);
  const version = `v${release.version}`;

  if (!marker) {
    if (overdue(release.tappedAt, now)) {
      await deps.post(
        productionNote(
          "A release has no result.",
          [`${version} of ${repository.name} has no result.`, noResult("release")],
          name(repository),
        ),
      );
      deps.production.finish(release.id, { ok: false, reason: noResult("release") }, new Date(now).toISOString());
    }

    return;
  }

  const result = {
    ok: marker.ok,
    ...(marker.kind ? { kind: marker.kind } : {}),
    ...(marker.rolledBack === undefined ? {} : { rolledBack: marker.rolledBack }),
    ...(marker.deployed === undefined ? {} : { deployed: marker.deployed }),
    ...(marker.bookmark ? { bookmark: marker.bookmark } : {}),
    ...(marker.bookmarkAt ? { bookmarkAt: marker.bookmarkAt } : {}),
    ...(marker.reason ? { reason: marker.reason } : {}),
  };
  const at = new Date(now).toISOString();
  // The API and web app are live: a success, or only the phone step failed after the live check passed.
  const live = marker.ok || (marker.deployed === true && marker.rolledBack === undefined);
  // A restore point exists only when migrations ran. It is offered (by finish) only when the old version is back or
  // nothing was deployed; with new code possibly live, an old schema under it would make things worse.
  const offersRestore = !live && restoreIsSafe(result);
  // The marker ends its reason with a sentence about the rollback, which the message already says in its own words.
  const rollbackSentence =
    / ?The previous version (was put back|could not be put back)\.$| ?There was no previous version to put back\.$/;
  const why = marker.reason ? [marker.reason.replace(rollbackSentence, "")].filter(Boolean) : [];

  if (live) {
    const lines = [
      `${version} is live.`,
      marker.ok ? (marker.kind ? kindWords[marker.kind] : "") : "",
      ...(marker.reason ? [marker.reason] : []),
    ];

    await deps.post(productionNote(`${version} is live.`, lines, marker.ok ? null : name(repository)));
    deps.production.finish(release.id, result, at);
    await tag(deps, repository, release, version);
    await followUp(deps, repository, release, marker.ok, marker.kind ?? null);

    return;
  }

  if (marker.rolledBack === true) {
    await deps.post(
      productionNote("A release failed its live check.", [
        `${version} failed its live check, so the previous version was put back. The database was not restored.`,
        ...why,
      ]),
    );
  } else if (marker.rolledBack === false) {
    await deps.post(
      productionNote(
        "Production could not be put back.",
        [`${version} failed, and production could not be put back to the previous version. Check GitHub now.`, ...why],
        name(repository),
      ),
    );
  } else {
    await deps.post(
      productionNote(
        "A release failed.",
        [
          marker.bookmark
            ? `${version} did not go out. The database migrations ran (or partly ran)${offersRestore ? "; a restore is offered next" : ""}.`
            : `${version} did not go out. Nothing changed in production.`,
          ...(marker.reason ? [marker.reason] : []),
        ],
        name(repository),
      ),
    );
  }

  // The restore is offered by finish itself, in the same statement.
  deps.production.finish(release.id, result, at);
}

/** Its own try, so a failure never undoes the release that was just recorded. Only a release that went well counts. */
async function followUp(
  deps: ProductionWatchDeps,
  repository: Repository,
  release: ProductionRelease,
  ok: boolean,
  kind: FinishedRelease["kind"],
): Promise<void> {
  try {
    await deps.afterRelease?.({
      id: release.id,
      repositoryId: release.repositoryId,
      sha: release.sha,
      version: release.version,
      proposedAt: release.proposedAt,
      tappedAt: release.tappedAt,
      kind,
      ok,
    });
  } catch (error) {
    console.error(`[production] the follow-up to the release of ${name(repository)} failed: ${cause(error)}`);
  }
}

/** A tag that cannot be made is only logged: the release is live whether or not GitHub lists it. */
async function tag(
  deps: ProductionWatchDeps,
  repository: Repository,
  release: ProductionRelease,
  version: string,
): Promise<void> {
  try {
    await deps.releases.create(repository.owner, repository.name, {
      tag: version,
      target: release.sha,
      title: version,
      notes: release.notes,
    });
  } catch (error) {
    console.error(`[production] could not make the GitHub release for ${name(repository)}: ${cause(error)}`);
  }
}
