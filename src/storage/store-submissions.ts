import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ProductionMarker } from "../releases/production-marker.ts";
import { noStepRunning } from "./app-production.ts";
import { inTransaction, openDatabase } from "./database.ts";

export const submissionStates = [
  "offered",
  "submitting",
  "waiting_for_build",
  "in_review",
  "approved",
  "rejected",
  "cancelled",
  "failed",
  "declined",
] as const;
export type SubmissionState = (typeof submissionStates)[number];

export type StoreSubmission = {
  id: string;
  repositoryId: string;
  releaseId: string;
  sha: string;
  mode: "offered" | "auto";
  state: SubmissionState;
  version: string | null;
  appId: string | null;
  // Only builds uploaded after this time count, for an automatic submission.
  afterTime: string | null;
  // The newest comment on the commit when the workflow was started, so only newer markers are read.
  commentAfter: number;
  dispatchedAt: string | null;
  nextCheckAt: string | null;
  tries: number;
  reason: string | null;
  // What the offer showed, as JSON; null for a submission that was never offered.
  listing: string | null;
  // When the row first became in review; the 14-day limit counts from here.
  reviewStartedAt: string | null;
  // Checks of a row in review that could not read Apple's state, in a row.
  checkFails: number;
  // When starting the row's runs first failed, in a row; null while they start.
  dispatchFailingSince: string | null;
  // The goal made from the owner's reply to a rejection.
  fixGoalId: string | null;
  // When the owner was told that a later release could not be sent while this one is open.
  blockedNoticeAt: string | null;
  createdAt: string;
  updatedAt: string;
};

/** What the workflow reported, as the marker parser in releases/production-marker.ts reads it. */
export type StoreMarker = ProductionMarker;

const row = z.object({
  id: z.string(),
  repository_id: z.string(),
  release_id: z.string(),
  sha: z.string(),
  mode: z.enum(["offered", "auto"]),
  state: z.enum(submissionStates),
  version: z.string().nullable(),
  app_id: z.string().nullable(),
  after_time: z.string().nullable(),
  comment_after: z.number().int(),
  dispatched_at: z.string().nullable(),
  next_check_at: z.string().nullable(),
  tries: z.number().int(),
  reason: z.string().nullable(),
  listing: z.string().nullable(),
  review_started_at: z.string().nullable(),
  check_fails: z.number().int(),
  dispatch_failing_since: z.string().nullable(),
  fix_goal_id: z.string().nullable(),
  blocked_notice_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

function toSubmission(value: unknown): StoreSubmission {
  const found = row.parse(value);

  return {
    id: found.id,
    repositoryId: found.repository_id,
    releaseId: found.release_id,
    sha: found.sha,
    mode: found.mode,
    state: found.state,
    version: found.version,
    appId: found.app_id,
    afterTime: found.after_time,
    commentAfter: found.comment_after,
    dispatchedAt: found.dispatched_at,
    nextCheckAt: found.next_check_at,
    tries: found.tries,
    reason: found.reason,
    listing: found.listing,
    reviewStartedAt: found.review_started_at,
    checkFails: found.check_fails,
    dispatchFailingSince: found.dispatch_failing_since,
    fixGoalId: found.fix_goal_id,
    blockedNoticeAt: found.blocked_notice_at,
    createdAt: found.created_at,
    updatedAt: found.updated_at,
  };
}

const hour = 3_600_000;
// A run that left no marker this long after it started is treated as lost.
const lostAfter = 2 * hour;
const sent = "('submitting', 'waiting_for_build', 'in_review')";
const columns = `id, repository_id, release_id, sha, mode, state, version, app_id, after_time, comment_after,
  dispatched_at, next_check_at, tries, reason, listing, review_started_at, check_fails, dispatch_failing_since,
  fix_goal_id, blocked_notice_at, created_at, updated_at`;

/** Where each app's trips to Apple's review stand. Times are ISO strings, which sort the way time does. */
export class StoreSubmissionStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  /** A new offer. An older unanswered offer is declined, and null means a submission is already on its way. */
  offer(
    repositoryId: string,
    releaseId: string,
    sha: string,
    at: string,
    listing: string | null = null,
  ): StoreSubmission | null {
    return this.begin(repositoryId, releaseId, sha, "offered", "offered", null, null, at, listing);
  }

  /** A submission with no tap, dispatched now. Null when one is already on its way. */
  startAuto(repositoryId: string, releaseId: string, sha: string, after: string, at: string): StoreSubmission | null {
    return this.begin(repositoryId, releaseId, sha, "auto", "submitting", after, at, at, null);
  }

  /**
   * The owner's tap. Works once, and only on an offer, so a second tap is refused. Also refused while a production
   * step of the repository runs: one may have started since the caller looked.
   */
  tap(id: string, at: string, commentAfter: number): boolean {
    const result = this.db
      .prepare(
        `UPDATE app_store_submissions SET state = 'submitting', dispatched_at = ?, comment_after = ?, updated_at = ?
         WHERE id = ? AND state = 'offered' AND ${noStepRunning("app_store_submissions.repository_id")}`,
      )
      .run(at, commentAfter, at, id);

    return Number(result.changes) === 1;
  }

  /**
   * The workflow could not be started for a tap: the offer can be tapped again. Its message is forgotten if it was
   * already changed to "sending", so the offer is posted again with its buttons.
   */
  untap(id: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE app_store_submissions SET state = 'offered', dispatched_at = NULL, updated_at = ?
         WHERE id = ? AND state = 'submitting' AND mode = 'offered'`,
      )
      .run(new Date().toISOString(), id);

    if (Number(result.changes) === 1) {
      this.db.prepare("DELETE FROM slack_messages WHERE kind = 'store' AND open <> 1 AND ref = ?").run(id);
    }

    return Number(result.changes) === 1;
  }

  /** An automatic submission whose workflow could not be started: it ends here, so the next release tries again. */
  fail(id: string, reason: string, at: string): void {
    this.db
      .prepare(
        `UPDATE app_store_submissions SET state = 'failed', reason = ?, next_check_at = NULL, updated_at = ?
         WHERE id = ? AND state = 'submitting'`,
      )
      .run(reason, at, id);
  }

  decline(id: string, at: string): void {
    this.db
      .prepare("UPDATE app_store_submissions SET state = 'declined', updated_at = ? WHERE id = ? AND state = 'offered'")
      .run(at, id);
  }

  /**
   * Notes one run of the workflow was started again, and when to look next (null: wait for its marker). A start
   * clears the failing-since mark; a start that then fails sets it again through dispatchFailed's `since`.
   */
  dispatched(id: string, at: string, commentAfter: number, nextCheckAt: string | null): void {
    this.db
      .prepare(
        `UPDATE app_store_submissions SET dispatched_at = ?, comment_after = ?, next_check_at = ?, updated_at = ?,
           dispatch_failing_since = NULL
         WHERE id = ? AND state IN ${sent}`,
      )
      .run(at, commentAfter, nextCheckAt, at, id);
  }

  /** A marker was read: the baseline moves past it, no run is out, and the next look is at `nextCheckAt`. */
  seen(id: string, at: string, commentAfter: number, nextCheckAt: string): void {
    this.db
      .prepare(
        `UPDATE app_store_submissions SET dispatched_at = NULL, comment_after = ?, next_check_at = ?, updated_at = ?,
           dispatch_failing_since = NULL
         WHERE id = ? AND state IN ${sent}`,
      )
      .run(commentAfter, nextCheckAt, at, id);
  }

  /** A check run reported that it could not read Apple's state. Counts it, and the next look is at `nextCheckAt`. */
  checkFailed(id: string, at: string, commentAfter: number, nextCheckAt: string): number {
    this.db
      .prepare(
        `UPDATE app_store_submissions SET dispatched_at = NULL, comment_after = ?, next_check_at = ?, updated_at = ?,
           dispatch_failing_since = NULL, check_fails = check_fails + 1
         WHERE id = ? AND state IN ${sent}`,
      )
      .run(commentAfter, nextCheckAt, at, id);

    return this.get(id)?.checkFails ?? 0;
  }

  /**
   * A run could not be started. Remembers since when that has been so, and looks again at `nextCheckAt`. A row that
   * waits for a build counts it as a try, since the send is tried again each time.
   */
  dispatchFailed(id: string, at: string, commentAfter: number, nextCheckAt: string, since: string = at): void {
    this.db
      .prepare(
        `UPDATE app_store_submissions SET dispatched_at = NULL, comment_after = ?, next_check_at = ?, updated_at = ?,
           dispatch_failing_since = COALESCE(dispatch_failing_since, ?),
           tries = CASE WHEN state = 'waiting_for_build' THEN tries + 1 ELSE tries END
         WHERE id = ? AND state IN ${sent}`,
      )
      .run(commentAfter, nextCheckAt, at, since, id);
  }

  /**
   * Moves a row by what the workflow reported. Apple having the app ("submitted") is the same as in review. A failed
   * run ends the row, and a marker that arrives after the row ended changes nothing.
   */
  record(id: string, marker: StoreMarker, at: string): void {
    const current = this.get(id);

    // A setup or release marker says nothing about the review.
    if (marker.step !== "store") {
      return;
    }

    if (!current || !["submitting", "waiting_for_build", "in_review"].includes(current.state)) {
      return;
    }

    const version = marker.version ?? current.version;
    const appId = marker.appId ?? current.appId;
    const next = (state: SubmissionState, tries: number, nextCheckAt: string | null, reason: string | null) =>
      this.db
        .prepare(
          `UPDATE app_store_submissions SET state = ?, version = ?, app_id = ?, tries = ?, next_check_at = ?,
             reason = ?, updated_at = ?, check_fails = 0, dispatch_failing_since = NULL,
             review_started_at = CASE WHEN ? = 'in_review' THEN COALESCE(review_started_at, ?) ELSE review_started_at END
           WHERE id = ?`,
        )
        .run(state, version, appId, tries, nextCheckAt, reason, at, state, at, id);
    const later = new Date(Date.parse(at) + hour).toISOString();

    if (!marker.ok) {
      next("failed", current.tries, null, marker.reason ?? "The store step failed.");
    } else if (marker.state === "waiting_for_build") {
      next("waiting_for_build", current.tries + 1, later, null);
    } else if (marker.state === "submitted" || marker.state === "in_review") {
      next("in_review", current.tries, later, null);
    } else if (marker.state === "approved" || marker.state === "rejected" || marker.state === "cancelled") {
      next(marker.state, current.tries, null, marker.reason ?? null);
    }
  }

  /** Rows to look at now: runs out for more than two hours, and builds or reviews whose next check has come. */
  due(now: string): StoreSubmission[] {
    const lost = new Date(Date.parse(now) - lostAfter).toISOString();

    return this.db
      .prepare(
        `SELECT ${columns} FROM app_store_submissions
         WHERE (state = 'submitting' AND dispatched_at < ?)
            OR (state IN ('waiting_for_build', 'in_review') AND next_check_at IS NOT NULL AND next_check_at <= ?)
            OR (state IN ('waiting_for_build', 'in_review') AND next_check_at IS NULL AND dispatched_at < ?)
         ORDER BY created_at`,
      )
      .all(lost, now, lost)
      .map(toSubmission);
  }

  /** The owner was told that a release could not be sent while this submission is open. */
  noticed(id: string, at: string): void {
    this.db.prepare("UPDATE app_store_submissions SET blocked_notice_at = ? WHERE id = ?").run(at, id);
  }

  /** Notes the goal made from the reply to this row's rejection. */
  linkFix(id: string, goalId: string): void {
    this.db.prepare("UPDATE app_store_submissions SET fix_goal_id = ? WHERE id = ?").run(goalId, id);
  }

  /** Every submission that is with the workflow or with Apple. */
  open(): StoreSubmission[] {
    return this.db
      .prepare(`SELECT ${columns} FROM app_store_submissions WHERE state IN ${sent} ORDER BY created_at`)
      .all()
      .map(toSubmission);
  }

  latest(repositoryId: string): StoreSubmission | null {
    const found = this.db
      .prepare(
        `SELECT ${columns} FROM app_store_submissions WHERE repository_id = ? AND state != 'declined'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(repositoryId);

    return found ? toSubmission(found) : null;
  }

  everApproved(repositoryId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM app_store_submissions WHERE repository_id = ? AND state = 'approved' LIMIT 1")
        .get(repositoryId) !== undefined
    );
  }

  get(id: string): StoreSubmission | null {
    const found = this.db.prepare(`SELECT ${columns} FROM app_store_submissions WHERE id = ?`).get(id);

    return found ? toSubmission(found) : null;
  }

  // The older offer is declined and the new row added in one step, so the one-open-row rule never sees both.
  private begin(
    repositoryId: string,
    releaseId: string,
    sha: string,
    mode: "offered" | "auto",
    state: "offered" | "submitting",
    after: string | null,
    dispatchedAt: string | null,
    at: string,
    listing: string | null,
  ): StoreSubmission | null {
    return inTransaction(this.db, () => {
      const busy = this.db
        .prepare(`SELECT 1 FROM app_store_submissions WHERE repository_id = ? AND state IN ${sent}`)
        .get(repositoryId);

      if (busy) {
        return null;
      }

      this.db
        .prepare(
          "UPDATE app_store_submissions SET state = 'declined', updated_at = ? WHERE repository_id = ? AND state = 'offered'",
        )
        .run(at, repositoryId);

      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO app_store_submissions
             (id, repository_id, release_id, sha, mode, state, after_time, dispatched_at, listing, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, repositoryId, releaseId, sha, mode, state, after, dispatchedAt, listing, at, at);

      return this.get(id);
    });
  }

  close(): void {
    this.db.close();
  }
}
