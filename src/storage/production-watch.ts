import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { inTransaction, openDatabase } from "./database.ts";

export type UptimeTarget = "api" | "web";
export type WatchStage = "staging" | "production";
export type ErrorKind = { fingerprint: string; sample: string; count: number };

const sampleMax = 200;

const uptimeRow = z.object({
  failures: z.number().int(),
  down_since: z.number().int().nullable(),
  announced_down: z.number().int().min(0).max(1),
  checked_at: z.number().int(),
});

const kindRow = z.object({ fingerprint: z.string(), sample: z.string(), count: z.number().int() });
const storedKindRow = z.object({
  fingerprint: z.string(),
  sample: z.string(),
  count: z.number().int(),
  first_seen: z.number(),
  last_seen: z.number(),
  announced: z.number().int(),
});
export type StoredKind = {
  fingerprint: string;
  sample: string;
  count: number;
  firstSeen: number;
  lastSeen: number;
  announced: boolean;
};

/** What the production watchers remember: where each check stands, which error kinds were seen, which warnings given. */
export class ProductionWatchStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  uptime(repositoryId: string, target: UptimeTarget) {
    const value = this.db
      .prepare(
        "SELECT failures, down_since, announced_down, checked_at FROM production_uptime WHERE repository_id = ? AND target = ?",
      )
      .get(repositoryId, target);

    if (!value) {
      return null;
    }

    const found = uptimeRow.parse(value);

    return {
      failures: found.failures,
      downSince: found.down_since,
      announcedDown: found.announced_down === 1,
      checkedAt: found.checked_at,
    };
  }

  /**
   * Notes one check and says what to tell. The second failure in a row means down, and it keeps saying so until
   * `announceDown` records that the post went out. A success after an announced down says back up the same way, until
   * `announceUp`. A success when "down" was never announced resets quietly. All of it is in the database, so a
   * restart in the middle loses nothing.
   */
  recordCheck(
    repositoryId: string,
    target: UptimeTarget,
    ok: boolean,
    at: number,
  ): { wentDown: boolean; cameUp: boolean; downFor?: number } {
    return inTransaction(this.db, () => {
      const before = this.uptime(repositoryId, target);

      if (ok) {
        if (before?.announcedDown === true) {
          const downFor = before.downSince !== null ? Math.max(0, at - before.downSince) : undefined;

          // Kept as it is until announceUp, so a refused post is tried again next minute.
          return { wentDown: false, cameUp: true, ...(downFor === undefined ? {} : { downFor }) };
        }

        this.db
          .prepare(
            `INSERT INTO production_uptime (repository_id, target, failures, down_since, announced_down, checked_at)
             VALUES (?, ?, 0, NULL, 0, ?)
             ON CONFLICT (repository_id, target) DO UPDATE
               SET failures = 0, down_since = NULL, announced_down = 0, checked_at = excluded.checked_at`,
          )
          .run(repositoryId, target, at);

        return { wentDown: false, cameUp: false };
      }

      const failures = (before?.failures ?? 0) + 1;
      const downSince = before?.downSince ?? at;

      this.db
        .prepare(
          `INSERT INTO production_uptime (repository_id, target, failures, down_since, announced_down, checked_at)
           VALUES (?, ?, ?, ?, 0, ?)
           ON CONFLICT (repository_id, target) DO UPDATE
             SET failures = excluded.failures, down_since = excluded.down_since, checked_at = excluded.checked_at`,
        )
        .run(repositoryId, target, failures, downSince, at);

      return { wentDown: failures >= 2 && before?.announcedDown !== true, cameUp: false };
    });
  }

  /** Records that "down" reached Slack. Called only after the post succeeded. */
  announceDown(repositoryId: string, target: UptimeTarget, at: number): void {
    this.db
      .prepare("UPDATE production_uptime SET announced_down = 1, checked_at = ? WHERE repository_id = ? AND target = ?")
      .run(at, repositoryId, target);
  }

  /** Records that "back up" reached Slack, and starts the check afresh. Called only after the post succeeded. */
  announceUp(repositoryId: string, target: UptimeTarget): void {
    this.db
      .prepare(
        "UPDATE production_uptime SET failures = 0, down_since = NULL, announced_down = 0 WHERE repository_id = ? AND target = ?",
      )
      .run(repositoryId, target);
  }

  cursor(repositoryId: string, stage: WatchStage): number | null {
    const value = this.db
      .prepare("SELECT read_to FROM production_watch_cursor WHERE repository_id = ? AND stage = ?")
      .get(repositoryId, stage);

    return value ? z.object({ read_to: z.number().int() }).parse(value).read_to : null;
  }

  setCursor(repositoryId: string, stage: WatchStage, to: number): void {
    this.db
      .prepare(
        `INSERT INTO production_watch_cursor (repository_id, stage, read_to) VALUES (?, ?, ?)
         ON CONFLICT (repository_id, stage) DO UPDATE SET read_to = excluded.read_to`,
      )
      .run(repositoryId, stage, to);
  }

  /** Keeps every kind seen, and returns only those this repository and stage had not seen before. */
  recordKinds(repositoryId: string, stage: WatchStage, kinds: readonly ErrorKind[], at: number): ErrorKind[] {
    return inTransaction(this.db, () => {
      const fresh: ErrorKind[] = [];
      const known = this.db.prepare(
        "SELECT 1 FROM production_error_kinds WHERE repository_id = ? AND stage = ? AND fingerprint = ?",
      );
      const insert = this.db.prepare(
        `INSERT INTO production_error_kinds (repository_id, stage, fingerprint, sample, first_seen, last_seen, count)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const again = this.db.prepare(
        `UPDATE production_error_kinds SET last_seen = ?, count = count + ?
         WHERE repository_id = ? AND stage = ? AND fingerprint = ?`,
      );

      for (const kind of kinds) {
        const sample = kind.sample.slice(0, sampleMax);

        if (known.get(repositoryId, stage, kind.fingerprint)) {
          again.run(at, kind.count, repositoryId, stage, kind.fingerprint);
        } else {
          insert.run(repositoryId, stage, kind.fingerprint, sample, at, at, kind.count);
          fresh.push({ fingerprint: kind.fingerprint, sample, count: kind.count });
        }
      }

      return fresh;
    });
  }

  /** Every kind recorded for a stage, with when each was first and last seen. */
  kinds(repositoryId: string, stage: WatchStage): StoredKind[] {
    return this.db
      .prepare(
        `SELECT fingerprint, sample, count, first_seen, last_seen, announced FROM production_error_kinds
         WHERE repository_id = ? AND stage = ? ORDER BY last_seen DESC, rowid DESC`,
      )
      .all(repositoryId, stage)
      .map((value) => {
        const found = storedKindRow.parse(value);

        return {
          fingerprint: found.fingerprint,
          sample: found.sample,
          count: found.count,
          firstSeen: found.first_seen,
          lastSeen: found.last_seen,
          announced: found.announced === 1,
        };
      });
  }

  /** Kinds recorded but not yet told, oldest first. A post that failed is found here and tried again. */
  unannounced(repositoryId: string, stage: WatchStage): ErrorKind[] {
    return this.db
      .prepare(
        `SELECT fingerprint, sample, count FROM production_error_kinds
         WHERE repository_id = ? AND stage = ? AND announced = 0 ORDER BY first_seen, rowid`,
      )
      .all(repositoryId, stage)
      .map((value) => kindRow.parse(value));
  }

  markAnnounced(repositoryId: string, stage: WatchStage, fingerprints: readonly string[]): void {
    inTransaction(this.db, () => {
      const mark = this.db.prepare(
        "UPDATE production_error_kinds SET announced = 1 WHERE repository_id = ? AND stage = ? AND fingerprint = ?",
      );

      for (const fingerprint of fingerprints) {
        mark.run(repositoryId, stage, fingerprint);
      }
    });
  }

  /** True when a staging error kind was first seen at or after `since`. */
  newStagingKindSince(repositoryId: string, since: number): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM production_error_kinds WHERE repository_id = ? AND stage = 'staging' AND first_seen >= ? LIMIT 1",
        )
        .get(repositoryId, since) !== undefined
    );
  }

  warned(metric: string, period: string, level: number): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM usage_warnings WHERE metric = ? AND period = ? AND level = ?")
        .get(metric, period, level) !== undefined
    );
  }

  recordWarning(metric: string, period: string, level: number, at: number): void {
    this.db
      .prepare("INSERT OR IGNORE INTO usage_warnings (metric, period, level, warned_at) VALUES (?, ?, ?, ?)")
      .run(metric, period, level, at);
  }

  close(): void {
    this.db.close();
  }
}
