import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "./database.ts";
import { archivableStates } from "./jobs.ts";
import { literals } from "./sql.ts";

/** How long a job put away (archived) keeps its progress notes, review notes and questions. */
export const detailRetentionMs = 90 * 24 * 60 * 60 * 1_000;

export type StorageSize = {
  /** The database file. */
  bytes: number;
  /** Space inside the file that deleted rows left behind and nothing uses yet. */
  freeBytes: number;
};

/**
 * Keeps the database from growing for ever. The job rows, their events, deliveries and usage stay (they are small and
 * the history and job numbers depend on them); the bulky text of jobs put away long ago is dropped, and the file is
 * compacted when much of it is free space.
 */
export class StorageMaintenance {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  /** Drop the detail of archived jobs that finished more than the retention period ago. Returns how many were trimmed. */
  pruneFinishedJobs(now = Date.now()): number {
    const cutoff = new Date(now - detailRetentionMs).toISOString();
    const states = literals(archivableStates);
    const tables = ["job_notes", "job_review_notes", "job_questions"];
    const withDetail = tables.map((table) => `SELECT job_id FROM ${table}`).join(" UNION ");
    const old = `
      SELECT id FROM jobs
      WHERE archived = 1 AND state IN (${states}) AND id IN (${withDetail})
        AND COALESCE((SELECT MAX(created_at) FROM job_events WHERE job_id = jobs.id), jobs.created_at) < ?
    `;

    this.db.exec("BEGIN IMMEDIATE");

    try {
      const ids = (this.db.prepare(old).all(cutoff) as { id: string }[]).map((row) => row.id);

      for (const id of ids) {
        for (const table of tables) {
          this.db.prepare(`DELETE FROM ${table} WHERE job_id = ?`).run(id);
        }
      }

      this.db.exec("COMMIT");
      return ids.length;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  size(): StorageSize {
    const pageSize = this.pragma("page_size");

    return { bytes: this.pragma("page_count") * pageSize, freeBytes: this.pragma("freelist_count") * pageSize };
  }

  /** Rewrite the file without its free space, when at least a quarter of it, and `minimumFreeBytes`, is free. */
  compactIfWasteful(options: { minimumFreeBytes?: number } = {}): boolean {
    const { bytes, freeBytes } = this.size();

    if (freeBytes < (options.minimumFreeBytes ?? 8 * 1024 * 1024) || freeBytes < bytes / 4) {
      return false;
    }

    this.db.exec("VACUUM");
    this.checkpoint();
    return true;
  }

  /** Fold the write-ahead log into the database file and empty it. */
  checkpoint(): void {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  close(): void {
    this.db.close();
  }

  private pragma(name: string): number {
    const row = this.db.prepare(`PRAGMA ${name}`).get() as Record<string, number>;

    return Number(row[name]);
  }
}
