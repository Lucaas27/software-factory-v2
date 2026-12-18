import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { openDatabase } from "./database.ts";

export type AppRepository = {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  releasedSha: string | null;
};

const row = z.object({
  id: z.string(),
  owner: z.string(),
  name: z.string(),
  default_branch: z.string(),
  released_sha: z.string().nullable(),
});

/** Which repositories started from the app template, and how far their commits have been told to Slack. */
export class AppReleaseStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  appRepositories(): AppRepository[] {
    return this.db
      .prepare(
        `SELECT id, owner, name, default_branch, released_sha FROM repositories
         WHERE app_template = 1 AND removed = 0 AND provider = 'github' ORDER BY owner COLLATE NOCASE, name COLLATE NOCASE`,
      )
      .all()
      .map((value) => {
        const found = row.parse(value);

        return {
          id: found.id,
          owner: found.owner,
          name: found.name,
          defaultBranch: found.default_branch,
          releasedSha: found.released_sha,
        };
      });
  }

  markReleased(id: string, sha: string): void {
    this.db.prepare("UPDATE repositories SET released_sha = ? WHERE id = ?").run(sha, id);
  }

  /** Safe to repeat: an approval that is retried marks the same repository again. */
  markApp(id: string): void {
    this.db.prepare("UPDATE repositories SET app_template = 1 WHERE id = ?").run(id);
  }

  close(): void {
    this.db.close();
  }
}
