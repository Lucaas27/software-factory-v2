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
   * Notes one check. The second failure in a row means down, said once. The first success after that means back up,
   * with how long it was down. Everything is kept in the database, so a restart in the middle loses nothing.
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
        const cameUp = before?.announcedDown === true;
        const downFor = cameUp && before.downSince !== null ? Math.max(0, at - before.downSince) : undefined;

        this.db
          .prepare(
            `INSERT INTO production_uptime (repository_id, target, failures, down_since, announced_down, checked_at)
             VALUES (?, ?, 0, NULL, 0, ?)
             ON CONFLICT (repository_id, target) DO UPDATE
               SET failures = 0, down_since = NULL, announced_down = 0, checked_at = excluded.checked_at`,
          )
          .run(repositoryId, target, at);

        return { wentDown: false, cameUp, ...(downFor === undefined ? {} : { downFor }) };
      }

      const failures = (before?.failures ?? 0) + 1;
      const downSince = before?.downSince ?? at;
      const wentDown = failures >= 2 && before?.announcedDown !== true;

      this.db
        .prepare(
          `INSERT INTO production_uptime (repository_id, target, failures, down_since, announced_down, checked_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (repository_id, target) DO UPDATE
             SET failures = excluded.failures, down_since = excluded.down_since,
               announced_down = excluded.announced_down, checked_at = excluded.checked_at`,
        )
        .run(repositoryId, target, failures, downSince, wentDown || before?.announcedDown ? 1 : 0, at);

      return { wentDown, cameUp: false };
    });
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
