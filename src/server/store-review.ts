import { lastProductionMarker, type ProductionMarker } from "../releases/production-marker.ts";
import { type SlackText, storeReviewMessage } from "../slack/messages.ts";
import type { StoreSubmission, StoreSubmissionStore } from "../storage/store-submissions.ts";
import { cause, type RepoComment } from "./release-watch.ts";

// Follows each submission to Apple's review. The workflow leaves one `store` marker per run on the release commit; this
// reads the newest one after the row's baseline, tells the owner what changed and moves the baseline on, so a marker is
// never read twice. While Apple has the app, a check is started about once an hour. Every message is posted before its
// state is recorded, so a post that fails is tried again next round.

const hour = 3_600_000;
const reviewLimit = 14 * 24 * hour;
const buildTries = 6;
// A run that left no marker this long after it started is treated as lost.
const lostAfter = 2 * hour;
// A run that could not be started is tried again after this.
const retryAfter = 10 * 60_000;
// Checks of a row in review that could not read Apple's state, in a row, before it is given up.
const checkTries = 6;
// Runs that could not be started for this long, in a row, end the row.
const dispatchGiveUp = 24 * hour;
const codeLeft = "The reviewer code could not be removed.";
// The template adds this sentence to a failed send's reason when it kept the reviewer code.
const codeKept = " The reviewer code is still set on the production Worker.";

type Repository = { id: string; owner: string; name: string; defaultBranch: string };

export type StoreReviewDeps = {
  submissions: Pick<
    StoreSubmissionStore,
    "open" | "due" | "record" | "dispatched" | "seen" | "get" | "checkFailed" | "dispatchFailed"
  >;
  production: {
    production(repositoryId: string): { apiUrl: string | null };
    stepRunning(repositoryId: string): boolean;
  };
  repositories: { list(): Repository[] };
  github: { comments(owner: string, name: string, sha: string): Promise<RepoComment[]> };
  dispatch(input: {
    owner: string;
    name: string;
    workflow: string;
    ref: string;
    inputs?: Record<string, string>;
  }): Promise<void>;
  /** Tells the owner. `ref` says what the message is about, so a reply to it can be understood. */
  post(message: SlackText, ref: string): Promise<void>;
  now?: () => number;
};

export async function followStoreReviews(deps: StoreReviewDeps): Promise<void> {
  const nowMs = (deps.now ?? Date.now)();
  const at = new Date(nowMs).toISOString();
  const due = new Set(deps.submissions.due(at).map((one) => one.id));

  for (const row of deps.submissions.open()) {
    // One submission failing never holds the others back.
    try {
      await follow(deps, row, { at, nowMs, due: due.has(row.id) });
    } catch (error) {
      console.error(`[store] following submission ${row.id} failed: ${cause(error)}`);
    }
  }
}

type Round = { at: string; nowMs: number; due: boolean };

async function follow(deps: StoreReviewDeps, row: StoreSubmission, round: Round): Promise<void> {
  const repository = deps.repositories.list().find((one) => one.id === row.repositoryId);

  if (!repository) {
    return;
  }

  // Only a row that is due, or has a run out that may have reported, is worth a read.
  if (!round.due && row.dispatchedAt === null) {
    return;
  }

  const comments = await deps.github.comments(repository.owner, repository.name, row.sha);
  const newest = comments.reduce((highest, comment) => Math.max(highest, comment.id ?? 0), row.commentAfter);
  const marker = lastProductionMarker(
    comments.filter((comment) => (comment.id ?? 0) > row.commentAfter),
    "store",
  );
  const later = new Date(round.nowMs + hour).toISOString();

  if (marker) {
    await seen(deps, row, marker, { ...round, newest, later });

    return;
  }

  if (row.state === "in_review" && overdue(row, round.nowMs)) {
    await end(
      deps,
      row,
      { kind: "stopped", version: row.version, appId: row.appId },
      "The review took longer than 14 days.",
      round.at,
    );

    return;
  }

  // A run that was started and left no marker for two hours is lost, whatever the row was waiting for.
  if (row.dispatchedAt !== null && round.nowMs - Date.parse(row.dispatchedAt) > lostAfter) {
    const reason = "The run stopped before it reported.";

    // Only a row still being sent is a failed send; later ones were sent, and only the following stops.
    if (row.state === "submitting") {
      await fail(deps, row, reason, round.at);
    } else {
      await end(
        deps,
        row,
        { kind: "lost_follow", version: row.version, appId: row.appId, lost: true, ...kept(row) },
        reason,
        round.at,
      );
    }

    return;
  }

  // A run is out: wait for its marker rather than start another.
  if (!round.due || row.dispatchedAt !== null) {
    return;
  }

  // The store run shares the production concurrency group: started during a release it could cancel a waiting one.
  // The row stays due, and this is neither a failure nor a try.
  if (deps.production.stepRunning(row.repositoryId)) {
    return;
  }

  const apiUrl = deps.production.production(row.repositoryId).apiUrl;

  if (!apiUrl) {
    await fail(deps, row, "The API address of production is missing.", round.at);

    return;
  }

  // The baseline moves before the run starts, so a marker from an earlier run on this commit is never read again.
  deps.submissions.dispatched(row.id, round.at, newest, later);

  try {
    await deps.dispatch({
      owner: repository.owner,
      name: repository.name,
      workflow: "store-review.yml",
      ref: repository.defaultBranch,
      inputs:
        row.state === "waiting_for_build"
          ? { action: "submit", sha: row.sha, api_url: apiUrl, after: row.afterTime ?? "" }
          : { action: "check", sha: row.sha, api_url: apiUrl, version: row.version ?? "" },
    });
  } catch (error) {
    // Not the row's end at once: it is due again soon, until it has been so for a day.
    console.error(`[store] could not start the run for submission ${row.id}: ${cause(error)}`);

    const since = Date.parse(row.dispatchFailingSince ?? round.at);

    if (round.nowMs - since >= dispatchGiveUp) {
      // Only a row still being sent is a failed send; a later one was sent, and only the following stops.
      const reason = "Couldn't start the check on GitHub for a day, so I stopped. Check the factory's GitHub access.";

      if (row.state === "submitting") {
        await fail(deps, row, reason, round.at);
      } else {
        await end(
          deps,
          row,
          { kind: "lost_follow", version: row.version, appId: row.appId, ...kept(row) },
          reason,
          round.at,
        );
      }

      return;
    }

    // The failed start is a try for a row that waits for a build, like a report that it is still waiting.
    if (row.state === "waiting_for_build" && row.tries + 1 >= buildTries) {
      await giveUp(deps, row, round.at);

      return;
    }

    // dispatched() above cleared the mark, so the first failure of the streak is passed back in.
    deps.submissions.dispatchFailed(
      row.id,
      round.at,
      newest,
      new Date(round.nowMs + retryAfter).toISOString(),
      row.dispatchFailingSince ?? round.at,
    );
  }
}

async function seen(
  deps: StoreReviewDeps,
  row: StoreSubmission,
  marker: ProductionMarker,
  round: Round & { newest: number; later: string },
): Promise<void> {
  const version = marker.version ?? row.version;
  const appId = marker.appId ?? row.appId;
  const note = (kind: "submitted" | "approved" | "rejected" | "cancelled") => ({
    kind,
    version,
    appId,
    // The state was read, so it is reported; only the owner needs to know the code is still in the app.
    ...(marker.reason === codeLeft ? { codeLeft: true } : {}),
  });

  if (!marker.ok && row.state === "in_review") {
    // A check that could not read Apple's state is tried again, not the end of the follow-up.
    if (row.checkFails + 1 >= checkTries) {
      await end(
        deps,
        row,
        { kind: "unreadable", version, appId },
        "The review state could not be read 6 times in a row.",
        round.at,
        marker,
      );

      return;
    }

    if (overdue(row, round.nowMs)) {
      await end(deps, row, { kind: "stopped", version, appId }, "The review took longer than 14 days.", round.at);

      return;
    }

    deps.submissions.checkFailed(row.id, round.at, round.newest, round.later);

    return;
  }

  if (!marker.ok) {
    await fail(deps, row, marker.reason ?? "The store step failed.", round.at, marker);

    return;
  }

  if (marker.state === "approved" || marker.state === "rejected" || marker.state === "cancelled") {
    await deps.post(storeReviewMessage(note(marker.state)), `${row.id}:${marker.state}`);
    deps.submissions.record(row.id, marker, round.at);

    return;
  }

  if (marker.state === "waiting_for_build") {
    // Told before it is recorded, so a post that fails leaves the count where it was.
    if (row.tries + 1 >= buildTries) {
      await giveUp(deps, row, round.at, marker);

      return;
    }

    deps.submissions.record(row.id, marker, round.at);
  } else if (marker.state === "submitted" || marker.state === "in_review") {
    // Only the first word of it is news; later checks that find it still in review say nothing.
    if (marker.state === "submitted") {
      await deps.post(storeReviewMessage(note("submitted")), `${row.id}:submitted`);
    }

    deps.submissions.record(row.id, marker, round.at);

    const now = deps.submissions.get(row.id);

    if (now?.state === "in_review" && overdue(now, round.nowMs)) {
      await end(deps, now, { kind: "stopped", version, appId }, "The review took longer than 14 days.", round.at);

      return;
    }
  } else {
    // A success that names no state tells nothing, and nothing would ever move the row again.
    await fail(deps, row, "The run reported no state.", round.at, marker);

    return;
  }

  // Still open: the marker is used up, no run is out, and the next look is an hour on.
  deps.submissions.seen(row.id, round.at, round.newest, round.later);
}

/** A build that Apple has not finished processing in 6 tries. Told before it is recorded, so a failed post is retried. */
async function giveUp(deps: StoreReviewDeps, row: StoreSubmission, at: string, marker?: ProductionMarker) {
  await deps.post(storeReviewMessage({ kind: "gave_up" }), `${row.id}:failed`);

  if (marker) {
    deps.submissions.record(row.id, marker, at);
  }

  deps.submissions.record(
    row.id,
    {
      step: "store",
      ok: false,
      reason: "Apple has not finished processing the build after 6 failed hourly checks in a row.",
    },
    at,
  );
}

// The reviewer code is set when the send starts, after the build is ready, so a row still waiting for a build has none.
const kept = (row: StoreSubmission) =>
  row.state === "in_review" || row.reviewStartedAt !== null ? { codeKept: true } : {};

function overdue(row: StoreSubmission, nowMs: number): boolean {
  // A row from before the start was kept counts from its creation, the earliest it could have entered review. The
  // dispatch time is no stand-in: each check moves it on, so the limit would never come.
  const started = Date.parse(row.reviewStartedAt ?? row.createdAt);

  return nowMs - started >= reviewLimit;
}

async function fail(
  deps: StoreReviewDeps,
  row: StoreSubmission,
  reason: string,
  at: string,
  marker?: ProductionMarker,
): Promise<void> {
  const kept = reason.includes(codeKept);

  await end(
    deps,
    row,
    { kind: "failed", reason: kept ? reason.replace(codeKept, "") : reason, ...(kept ? { codeKept: true } : {}) },
    reason,
    at,
    marker,
  );
}

/** Tells the owner, then ends the row as failed. */
async function end(
  deps: StoreReviewDeps,
  row: StoreSubmission,
  news: Parameters<typeof storeReviewMessage>[0],
  reason: string,
  at: string,
  marker?: ProductionMarker,
): Promise<void> {
  const ref = news.kind === "stopped" ? `${row.id}:stopped` : `${row.id}:failed`;

  await deps.post(storeReviewMessage(news), ref);
  deps.submissions.record(row.id, { ...marker, step: "store", ok: false, reason }, at);
}
