import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { openDatabase } from "./database.ts";

const row = z.object({ commit_sha: z.string(), seen_at: z.string() });

/** Which commit the worker runs, as it reports with each claim. */
export class FactoryProcessStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  /**
   * Notes the worker's commit. A claim comes every few seconds, so only a new commit or a minute gone by is written.
   */
  workerSeen(commit: string, at: string): void {
    this.db
      .prepare(
        `INSERT INTO factory_processes (name, commit_sha, seen_at) VALUES ('worker', ?, ?)
         ON CONFLICT (name) DO UPDATE SET commit_sha = excluded.commit_sha, seen_at = excluded.seen_at
         WHERE factory_processes.commit_sha <> excluded.commit_sha
            OR julianday(excluded.seen_at) - julianday(factory_processes.seen_at) >= 60.0 / 86400`,
      )
      .run(commit, at);
  }

  worker(): { commit: string; seenAt: string } | null {
    const value = this.db.prepare("SELECT commit_sha, seen_at FROM factory_processes WHERE name = 'worker'").get();

    if (!value) {
      return null;
    }

    const found = row.parse(value);

    return { commit: found.commit_sha, seenAt: found.seen_at };
  }

  close(): void {
    this.db.close();
  }
}
