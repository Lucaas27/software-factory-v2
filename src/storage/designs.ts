import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { designFileProblem, designLimits, designPackProblem } from "../goals/design-pack.ts";
import { inTransaction, openDatabase } from "./database.ts";

export class InvalidDesignError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidDesignError";
  }
}

/** The run already holds as much as a pack may, or its pack was already finished. */
export class DesignLimitError extends InvalidDesignError {
  constructor(message: string) {
    super(message);
    this.name = "DesignLimitError";
  }
}

const fileRow = z.object({ path: z.string(), bytes: z.instanceof(Uint8Array) });

/**
 * A goal's design versions. A planner run's files are staged first and become a version only when the whole pack
 * passes, so no one is shown half a design.
 */
export class DesignStore {
  private readonly db: DatabaseSync;

  /** With an open connection instead of a path, its changes are part of the caller's transaction. */
  constructor(source: string | DatabaseSync) {
    this.db = typeof source === "string" ? openDatabase(source) : source;
  }

  /** Keeps one file of a run's pack. Sending a path again replaces it. */
  stage(goalId: string, jobId: string, generation: number, path: string, bytes: Uint8Array, now = Date.now()): void {
    const problem = designFileProblem(path, bytes);

    if (problem) {
      throw new InvalidDesignError(problem);
    }

    inTransaction(this.db, () => {
      const run = z.object({ files: z.number(), bytes: z.number().nullable(), sealed: z.number().nullable() }).parse(
        this.db
          .prepare(`
          SELECT count(CASE WHEN path <> ? THEN 1 END) files, sum(CASE WHEN path <> ? THEN length(bytes) END) bytes,
            max(version IS NOT NULL) sealed
          FROM design_files WHERE job_id = ? AND generation = ?
        `)
          .get(path, path, jobId, generation),
      );

      if (run.sealed) {
        throw new DesignLimitError("This run's design was already finished.");
      }

      if (run.files >= designLimits.files) {
        throw new DesignLimitError(`The design has more than ${designLimits.files} files.`);
      }

      if ((run.bytes ?? 0) + bytes.byteLength > designLimits.totalBytes) {
        throw new DesignLimitError("The design is larger than 4 MB in all.");
      }

      this.db
        .prepare(`
        INSERT OR REPLACE INTO design_files (goal_id, job_id, generation, version, path, bytes, created_at)
        VALUES (?, ?, ?, NULL, ?, ?, ?)
      `)
        .run(goalId, jobId, generation, path, bytes, now);
    });
  }

  /**
   * Makes a run's staged files the goal's next version and links the plan to it. A pack that fails the checks is
   * thrown away, and null returned.
   */
  seal(goalId: string, jobId: string, generation: number, planId: number): number | null {
    return inTransaction(this.db, () => {
      const staged = this.db
        .prepare(`
        SELECT path, bytes FROM design_files
        WHERE goal_id = ? AND job_id = ? AND generation = ? AND version IS NULL ORDER BY path
      `)
        .all(goalId, jobId, generation)
        .map((row) => fileRow.parse(row));

      if (designPackProblem(staged)) {
        this.db
          .prepare("DELETE FROM design_files WHERE job_id = ? AND generation = ? AND version IS NULL")
          .run(jobId, generation);
        return null;
      }

      const version = (this.latest(goalId) ?? 0) + 1;
      this.db
        .prepare(`
        UPDATE design_files SET version = ? WHERE goal_id = ? AND job_id = ? AND generation = ? AND version IS NULL
      `)
        .run(version, goalId, jobId, generation);
      this.db
        .prepare("UPDATE goal_plans SET design_version = ? WHERE id = ? AND goal_id = ?")
        .run(version, planId, goalId);

      return version;
    });
  }

  file(goalId: string, version: number, path: string): Uint8Array | null {
    const row = this.db
      .prepare("SELECT path, bytes FROM design_files WHERE goal_id = ? AND version = ? AND path = ?")
      .get(goalId, version, path);

    return row ? fileRow.parse(row).bytes : null;
  }

  files(goalId: string, version: number): { path: string; bytes: Uint8Array }[] {
    return this.db
      .prepare("SELECT path, bytes FROM design_files WHERE goal_id = ? AND version = ? ORDER BY path")
      .all(goalId, version)
      .map((row) => fileRow.parse(row));
  }

  latest(goalId: string): number | null {
    return z
      .object({ version: z.number().int().nullable() })
      .parse(this.db.prepare("SELECT max(version) version FROM design_files WHERE goal_id = ?").get(goalId)).version;
  }

  /** Every version and staged file of the goal. */
  remove(goalId: string): void {
    this.db.prepare("DELETE FROM design_files WHERE goal_id = ?").run(goalId);
  }

  close(): void {
    this.db.close();
  }
}
