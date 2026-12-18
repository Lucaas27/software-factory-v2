import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { inTransaction, openDatabase } from "./database.ts";

export type SetupState = "none" | "starting" | "done" | "failed";
export type ReleaseState = "proposed" | "declined" | "superseded" | "releasing" | "released" | "rolled_back" | "failed";
export type RestoreState = "none" | "offered" | "restoring" | "restored" | "failed";

export type AppProduction = {
  setupState: SetupState;
  setupSha: string | null;
  setupStartedAt: string | null;
  // Comments with an id at or below this were there before the tap, so they are not its result.
  setupAfter: number;
};

export type ProductionRelease = {
  id: string;
  repositoryId: string;
  goalId: string;
  sha: string;
  version: string;
  notes: string;
  databaseChange: string;
  state: ReleaseState;
  proposedAt: string;
  tappedAt: string | null;
  finishedAt: string | null;
  kind: "update" | "build" | "none" | null;
  // Null until the release has finished. True when the API and web app are live, even if the phone step failed.
  deployed: boolean | null;
  bookmark: string | null;
  bookmarkAt: string | null;
  reason: string | null;
  restoreState: RestoreState;
  restoreStartedAt: string | null;
  restoreAfter: number;
};

export type ProposalInput = {
  repositoryId: string;
  goalId: string;
  sha: string;
  version: string;
  notes: string;
  databaseChange: string;
  at: string;
};

/** The fields of a parsed release marker that the store keeps. */
export type FinishResult = {
  ok: boolean;
  kind?: "update" | "build" | "none";
  rolledBack?: boolean;
  deployed?: boolean;
  bookmark?: string;
  bookmarkAt?: string;
  reason?: string;
};

const productionRow = z.object({
  setup_state: z.enum(["none", "starting", "done", "failed"]),
  setup_sha: z.string().nullable(),
  setup_started_at: z.string().nullable(),
  setup_after: z.number().int(),
});

const releaseRow = z.object({
  id: z.string(),
  repository_id: z.string(),
  goal_id: z.string(),
  sha: z.string(),
  version: z.string(),
  notes: z.string(),
  database_change: z.string(),
  state: z.enum(["proposed", "declined", "superseded", "releasing", "released", "rolled_back", "failed"]),
  proposed_at: z.string(),
  tapped_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  kind: z.enum(["update", "build", "none"]).nullable(),
  deployed: z.number().int().min(0).max(1).nullable(),
  bookmark: z.string().nullable(),
  bookmark_at: z.string().nullable(),
  reason: z.string().nullable(),
  restore_state: z.enum(["none", "offered", "restoring", "restored", "failed"]),
  restore_started_at: z.string().nullable(),
  restore_after: z.number().int(),
});

function toRelease(value: unknown): ProductionRelease {
  const found = releaseRow.parse(value);

  return {
    id: found.id,
    repositoryId: found.repository_id,
    goalId: found.goal_id,
    sha: found.sha,
    version: found.version,
    notes: found.notes,
    databaseChange: found.database_change,
    state: found.state,
    proposedAt: found.proposed_at,
    tappedAt: found.tapped_at,
    finishedAt: found.finished_at,
    kind: found.kind,
    deployed: found.deployed === null ? null : found.deployed === 1,
    bookmark: found.bookmark,
    bookmarkAt: found.bookmark_at,
    reason: found.reason,
    restoreState: found.restore_state,
    restoreStartedAt: found.restore_started_at,
    restoreAfter: found.restore_after,
  };
}

/** Where each app's production stands: whether it is set up, and every release proposed, tapped and finished. */
export class AppProductionStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  production(repositoryId: string): AppProduction {
    const value = this.db
      .prepare(
        "SELECT setup_state, setup_sha, setup_started_at, setup_after FROM app_production WHERE repository_id = ?",
      )
      .get(repositoryId);

    if (!value) {
      return { setupState: "none", setupSha: null, setupStartedAt: null, setupAfter: 0 };
    }

    const found = productionRow.parse(value);

    return {
      setupState: found.setup_state,
      setupSha: found.setup_sha,
      setupStartedAt: found.setup_started_at,
      setupAfter: found.setup_after,
    };
  }

  /**
   * False when setup is already running or done, so a second tap starts nothing. `sha` is the commit setup posts on;
   * `after` is the newest comment id on it now, so a marker left by an earlier try is not read as this one's result.
   */
  markSetupStarting(repositoryId: string, sha: string, at: string, after = 0): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO app_production (repository_id, setup_state, setup_sha, setup_started_at, setup_after)
         VALUES (?, 'starting', ?, ?, ?)
         ON CONFLICT (repository_id) DO UPDATE
           SET setup_state = 'starting', setup_sha = excluded.setup_sha, setup_started_at = excluded.setup_started_at,
             setup_after = excluded.setup_after
           WHERE app_production.setup_state IN ('none', 'failed')`,
      )
      .run(repositoryId, sha, at, after);

    return result.changes > 0;
  }

  /**
   * Lets Slack post a proposal's message again. A message that was already settled (its buttons taken away because the
   * tap looked like it worked) would otherwise stay without buttons for good. One still open is kept: its buttons work.
   */
  private forgetMessages(refs: { sql: string; params: string[] }): void {
    this.db
      .prepare(`DELETE FROM slack_messages WHERE kind = 'production' AND open <> 1 AND ref IN (${refs.sql})`)
      .run(...refs.params);
  }

  private forgetSetupMessages(repositoryId: string): void {
    this.forgetMessages({
      sql: "SELECT id || ':setup' FROM app_production_releases WHERE repository_id = ?",
      params: [repositoryId],
    });
  }

  /** Setup could not be started on GitHub: back to not started. Applies only to the start that was recorded. */
  cancelSetup(repositoryId: string, sha: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE app_production SET setup_state = 'none', setup_sha = NULL, setup_started_at = NULL, setup_after = 0
         WHERE repository_id = ? AND setup_state = 'starting' AND setup_sha = ?`,
      )
      .run(repositoryId, sha);

    if (result.changes > 0) {
      this.forgetSetupMessages(repositoryId);
    }

    return result.changes > 0;
  }

  /** Records setup's result. It only applies while setup is running. A failure brings the Set up production button back. */
  markSetup(repositoryId: string, ok: boolean): void {
    const result = this.db
      .prepare("UPDATE app_production SET setup_state = ? WHERE repository_id = ? AND setup_state = 'starting'")
      .run(ok ? "done" : "failed", repositoryId);

    if (!ok && result.changes > 0) {
      this.forgetSetupMessages(repositoryId);
    }
  }

  get(id: string): ProductionRelease | null {
    const value = this.db.prepare("SELECT * FROM app_production_releases WHERE id = ?").get(id);

    return value ? toRelease(value) : null;
  }

  /** Null when that commit already has a proposal, in any state. Earlier open proposals of the repository are superseded. */
  propose(input: ProposalInput): ProductionRelease | null {
    return inTransaction(this.db, () => {
      const id = randomUUID();
      const inserted = this.db
        .prepare(
          `INSERT INTO app_production_releases
             (id, repository_id, goal_id, sha, version, notes, database_change, proposed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repository_id, sha) DO NOTHING`,
        )
        .run(
          id,
          input.repositoryId,
          input.goalId,
          input.sha,
          input.version,
          input.notes,
          input.databaseChange,
          input.at,
        );

      if (inserted.changes === 0) {
        return null;
      }

      this.db
        .prepare(
          "UPDATE app_production_releases SET state = 'superseded' WHERE repository_id = ? AND state = 'proposed' AND id != ?",
        )
        .run(input.repositoryId, id);

      return this.get(id);
    });
  }

  /** True when the commit has a proposal in any state, so it is never proposed again. */
  hasSha(repositoryId: string, sha: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM app_production_releases WHERE repository_id = ? AND sha = ? LIMIT 1")
        .get(repositoryId, sha) !== undefined
    );
  }

  /**
   * Notes which goals are done. The first look at a repository records every done goal (and the look itself) as
   * baseline, so goals that finished before the factory watched trigger nothing.
   */
  recordDoneGoals(repositoryId: string, goalIds: readonly string[], now: number): void {
    inTransaction(this.db, () => {
      const first = this.db.prepare("SELECT 1 FROM app_goals_done WHERE repository_id = ? LIMIT 1").get(repositoryId);
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO app_goals_done (goal_id, repository_id, seen_at, baseline) VALUES (?, ?, ?, ?)",
      );

      if (!first) {
        insert.run(`repository:${repositoryId}`, repositoryId, now, 1);
      }

      for (const goalId of goalIds) {
        insert.run(goalId, repositoryId, now, first ? 0 : 1);
      }
    });
  }

  /** The newest goal first seen done after the repository's newest proposal, or null. */
  triggerGoal(repositoryId: string): { goalId: string; seenAt: number } | null {
    const newest = this.db
      .prepare(
        "SELECT proposed_at FROM app_production_releases WHERE repository_id = ? ORDER BY proposed_at DESC LIMIT 1",
      )
      .get(repositoryId);
    const after = newest ? Date.parse(z.object({ proposed_at: z.string() }).parse(newest).proposed_at) : -1;
    const value = this.db
      .prepare(
        `SELECT goal_id, seen_at FROM app_goals_done
         WHERE repository_id = ? AND baseline = 0 AND seen_at > ? ORDER BY seen_at DESC, rowid DESC LIMIT 1`,
      )
      .get(repositoryId, Number.isNaN(after) ? -1 : after);

    if (!value) {
      return null;
    }

    const found = z.object({ goal_id: z.string(), seen_at: z.number() }).parse(value);

    return { goalId: found.goal_id, seenAt: found.seen_at };
  }

  /** Starts the release. Only a proposal can be tapped, so a second tap gets null. */
  tap(id: string, at: string): ProductionRelease | null {
    const result = this.db
      .prepare(
        "UPDATE app_production_releases SET state = 'releasing', tapped_at = ? WHERE id = ? AND state = 'proposed'",
      )
      .run(at, id);

    return result.changes > 0 ? this.get(id) : null;
  }

  /** The release could not be started on GitHub: it can be tapped again. Applies only while no marker was recorded. */
  untap(id: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE app_production_releases SET state = 'proposed', tapped_at = NULL
         WHERE id = ? AND state = 'releasing' AND finished_at IS NULL AND bookmark IS NULL`,
      )
      .run(id);

    if (result.changes > 0) {
      this.forgetMessages({ sql: "SELECT ? || ':release'", params: [id] });
    }

    return result.changes > 0;
  }

  decline(id: string): void {
    this.db
      .prepare("UPDATE app_production_releases SET state = 'declined' WHERE id = ? AND state = 'proposed'")
      .run(id);
  }

  /**
   * Records the release marker's result. Released means the API and web app are live, so a phone failure after a
   * passing check still counts, with its reason kept as the warning. Applies once, to a release that is running.
   */
  finish(id: string, result: FinishResult, at: string): void {
    // A rollback that was tried and failed (rolledBack false) leaves production in an unknown state, so it is a failure.
    const state = result.ok
      ? "released"
      : result.rolledBack === true
        ? "rolled_back"
        : result.deployed === true && result.rolledBack === undefined
          ? "released"
          : "failed";

    this.db
      .prepare(
        `UPDATE app_production_releases
         SET state = ?, finished_at = ?, kind = ?, deployed = ?, bookmark = ?, bookmark_at = ?, reason = ?
         WHERE id = ? AND state = 'releasing'`,
      )
      .run(
        state,
        at,
        result.kind ?? null,
        result.deployed === undefined ? null : result.deployed ? 1 : 0,
        result.bookmark ?? null,
        result.bookmarkAt ?? null,
        result.reason ?? null,
        id,
      );
  }

  /** Offers the database restore. False when the release has no bookmark of its own or is not finished. */
  offerRestore(id: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE app_production_releases SET restore_state = 'offered'
         WHERE id = ? AND restore_state = 'none' AND bookmark IS NOT NULL
           AND state IN ('released', 'rolled_back', 'failed')`,
      )
      .run(id);

    return result.changes > 0;
  }

  /** The bookmark and sha to restore, from this release's own marker. Null unless a restore is offered. */
  startRestore(id: string, at: string, after = 0): { bookmark: string; sha: string } | null {
    // One guarded statement, so two taps cannot both start it.
    const value = this.db
      .prepare(
        `UPDATE app_production_releases SET restore_state = 'restoring', restore_started_at = ?, restore_after = ?
         WHERE id = ? AND restore_state = 'offered' AND bookmark IS NOT NULL RETURNING bookmark, sha`,
      )
      .get(at, after, id);

    return value ? z.object({ bookmark: z.string(), sha: z.string() }).parse(value) : null;
  }

  /** The restore could not be started on GitHub: it is offered again. Applies only while no result was recorded. */
  cancelRestore(id: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE app_production_releases SET restore_state = 'offered', restore_started_at = NULL, restore_after = 0 WHERE id = ? AND restore_state = 'restoring'",
      )
      .run(id);

    if (result.changes > 0) {
      this.forgetMessages({ sql: "SELECT ? || ':restore'", params: [id] });
    }

    return result.changes > 0;
  }

  finishRestore(id: string, ok: boolean): void {
    this.db
      .prepare("UPDATE app_production_releases SET restore_state = ? WHERE id = ? AND restore_state = 'restoring'")
      .run(ok ? "restored" : "failed", id);
  }

  /** What is still waiting for a result: releases being deployed or restored, and setups that have started. */
  open(): { releases: ProductionRelease[]; setups: ({ repositoryId: string } & AppProduction)[] } {
    const releases = this.db
      .prepare(
        "SELECT * FROM app_production_releases WHERE state = 'releasing' OR restore_state = 'restoring' ORDER BY proposed_at",
      )
      .all()
      .map(toRelease);
    const setups = this.db
      .prepare("SELECT * FROM app_production WHERE setup_state = 'starting' ORDER BY setup_started_at")
      .all()
      .map((value) => ({
        repositoryId: z.object({ repository_id: z.string() }).parse(value).repository_id,
        ...(() => {
          const found = productionRow.parse(value);

          return {
            setupState: found.setup_state,
            setupSha: found.setup_sha,
            setupStartedAt: found.setup_started_at,
            setupAfter: found.setup_after,
          };
        })(),
      }));

    return { releases, setups };
  }

  /** The newest release that went live. */
  lastReleased(repositoryId: string): ProductionRelease | null {
    const value = this.db
      .prepare(
        `SELECT * FROM app_production_releases WHERE repository_id = ? AND state = 'released'
         ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
      )
      .get(repositoryId);

    return value ? toRelease(value) : null;
  }

  /** The newest release row in any state, which is where the repository's production stands now. */
  latestRelease(repositoryId: string): ProductionRelease | null {
    const value = this.db
      .prepare(
        "SELECT * FROM app_production_releases WHERE repository_id = ? ORDER BY proposed_at DESC, rowid DESC LIMIT 1",
      )
      .get(repositoryId);

    return value ? toRelease(value) : null;
  }

  close(): void {
    this.db.close();
  }
}
