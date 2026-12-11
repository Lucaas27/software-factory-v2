import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { changeType } from "../delivery/conventional.ts";
import type { ReleaseItem } from "../releases/plan.ts";
import { openDatabase } from "./database.ts";

export type Release = {
  id: number;
  repositoryId: string;
  version: string;
  notes: string;
  url: string | null;
  createdAt: number;
};
// A finished job with a pull request that no release has included yet. `merged` is true when the factory merged it;
// otherwise the pull request is checked with the host before it is released.
export type ReleaseCandidate = ReleaseItem & { merged: boolean };

import { placeholders } from "./sql.ts";

const releaseRow = z.object({
  id: z.number(),
  repository_id: z.string(),
  version: z.string(),
  notes: z.string(),
  url: z.string().nullable(),
  created_at: z.number(),
});

const candidateRow = z.object({
  id: z.string(),
  title: z.string(),
  change_type: changeType,
  status: z.enum(["merged", "pull_request_open"]),
  pull_request_url: z.string().nullable(),
  pull_request_number: z.number().nullable(),
});

function toRelease(value: unknown): Release {
  const row = releaseRow.parse(value);
  return {
    id: row.id,
    repositoryId: row.repository_id,
    version: row.version,
    notes: row.notes,
    url: row.url,
    createdAt: row.created_at,
  };
}

export class ReleaseConflictError extends Error {}

export class ReleaseStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  candidates(repositoryId: string): ReleaseCandidate[] {
    const rows = this.db
      .prepare(`
      SELECT j.id, j.title, j.change_type, d.status, d.pull_request_url, d.pull_request_number
      FROM jobs j
      JOIN job_deliveries d ON d.job_id = j.id
        AND d.generation = (SELECT MAX(generation) FROM job_deliveries WHERE job_id = j.id)
      WHERE j.repository_id = ? AND j.state = 'done' AND d.status IN ('merged', 'pull_request_open')
        AND d.pull_request_number IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM release_jobs r WHERE r.job_id = j.id)
      ORDER BY j.created_at, j.rowid
      LIMIT 500
    `)
      .all(z.string().uuid().parse(repositoryId));

    return rows.map((value) => {
      const row = candidateRow.parse(value);
      return {
        jobId: row.id,
        title: row.title,
        changeType: row.change_type,
        pullRequestUrl: row.pull_request_url,
        pullRequestNumber: row.pull_request_number,
        merged: row.status === "merged",
      };
    });
  }

  /** When the oldest of these jobs finished, in milliseconds; null for none. */
  waitingSince(jobIds: readonly string[]): number | null {
    if (jobIds.length === 0) {
      return null;
    }

    const row = this.db
      .prepare(`
      SELECT MIN(last) at FROM (
        SELECT COALESCE((SELECT MAX(created_at) FROM job_events WHERE job_id = j.id), j.created_at) last
        FROM jobs j WHERE j.id IN (${placeholders(jobIds)})
      )
    `)
      .get(...jobIds) as { at: string | null };

    return row.at ? Date.parse(row.at) : null;
  }

  /** Whether one of these jobs belongs to an approved goal whose jobs are all done. */
  finishedGoalAmong(jobIds: readonly string[]): boolean {
    if (jobIds.length === 0) {
      return false;
    }

    return Boolean(
      this.db
        .prepare(`
      SELECT 1 FROM jobs j JOIN goals g ON g.id = j.goal_id
      WHERE j.id IN (${placeholders(jobIds)}) AND g.state = 'approved'
        AND NOT EXISTS (SELECT 1 FROM jobs other WHERE other.goal_id = g.id AND other.state <> 'done')
      LIMIT 1
    `)
        .get(...jobIds),
    );
  }

  history(repositoryId: string, limit = 20): Release[] {
    return this.db
      .prepare("SELECT * FROM releases WHERE repository_id = ? ORDER BY id DESC LIMIT ?")
      .all(z.string().uuid().parse(repositoryId), limit)
      .map(toRelease);
  }

  last(repositoryId: string): Release | null {
    return this.history(repositoryId, 1)[0] ?? null;
  }

  record(
    input: { repositoryId: string; version: string; notes: string; url: string | null; jobIds: string[] },
    now = Date.now(),
  ): Release {
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const result = this.db
        .prepare(`
        INSERT INTO releases (repository_id, version, notes, url, created_at) VALUES (?, ?, ?, ?, ?)
      `)
        .run(input.repositoryId, input.version, input.notes, input.url, now);
      const id = Number(result.lastInsertRowid);
      const link = this.db.prepare("INSERT INTO release_jobs (job_id, release_id) VALUES (?, ?)");

      for (const jobId of input.jobIds) {
        link.run(jobId, id);
      }

      this.db.exec("COMMIT");
      return toRelease(this.db.prepare("SELECT * FROM releases WHERE id = ?").get(id));
    } catch (error) {
      this.db.exec("ROLLBACK");

      if (error instanceof Error && /UNIQUE|PRIMARY KEY/.test(error.message)) {
        throw new ReleaseConflictError("That version or one of its jobs was already released");
      }

      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
