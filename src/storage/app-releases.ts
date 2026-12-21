import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { openDatabase } from "./database.ts";

export type AppRepository = {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  releasedSha: string | null;
  // What staging last showed: the newest commit with an ok marker and when it was announced, and the last failure.
  lastOkSha: string | null;
  lastOkAt: string | null;
  lastFailedAt: string | null;
  /** False for a product that is its web app alone. */
  phone?: boolean;
};

/** Staging's website, and its phone app published as a web page. */
export type StagingLinks = { web?: string; phone?: string };

const row = z.object({
  id: z.string(),
  owner: z.string(),
  name: z.string(),
  default_branch: z.string(),
  released_sha: z.string().nullable(),
  last_ok_sha: z.string().nullable(),
  last_ok_at: z.string().nullable(),
  last_failed_at: z.string().nullable(),
  phone_app: z.number(),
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
        `SELECT id, owner, name, default_branch, released_sha, last_ok_sha, last_ok_at, last_failed_at, phone_app FROM repositories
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
          lastOkSha: found.last_ok_sha,
          lastOkAt: found.last_ok_at,
          lastFailedAt: found.last_failed_at,
          phone: found.phone_app === 1,
        };
      });
  }

  /** Whether the repository started from the app template. */
  isApp(id: string): boolean {
    return (
      this.db.prepare("SELECT 1 FROM repositories WHERE id = ? AND app_template = 1 AND removed = 0").get(id) !==
      undefined
    );
  }

  markReleased(id: string, sha: string): void {
    this.db.prepare("UPDATE repositories SET released_sha = ? WHERE id = ?").run(sha, id);
  }

  /** An announced ok staging marker: this commit is the candidate for production from `at` on. */
  markOk(id: string, sha: string, at: string): void {
    this.db.prepare("UPDATE repositories SET last_ok_sha = ?, last_ok_at = ? WHERE id = ?").run(sha, at, id);
  }

  /** An announced failed staging marker, or a commit no staging run reported on. */
  markFailed(id: string, at: string): void {
    this.db.prepare("UPDATE repositories SET last_failed_at = ? WHERE id = ?").run(at, id);
  }

  /** Staging's newest addresses. A link a run did not name is kept, so a failed preview leaves the last good one. */
  setStagingLinks(id: string, links: StagingLinks): void {
    this.db
      .prepare(
        `UPDATE repositories SET staging_web_url = COALESCE(?, staging_web_url),
           staging_phone_url = COALESCE(?, staging_phone_url) WHERE id = ?`,
      )
      .run(links.web ?? null, links.phone ?? null, id);
  }

  stagingLinks(id: string): StagingLinks {
    const found = z
      .object({ staging_web_url: z.string().nullable(), staging_phone_url: z.string().nullable() })
      .optional()
      .parse(this.db.prepare("SELECT staging_web_url, staging_phone_url FROM repositories WHERE id = ?").get(id));

    return {
      ...(found?.staging_web_url ? { web: found.staging_web_url } : {}),
      ...(found?.staging_phone_url ? { phone: found.staging_phone_url } : {}),
    };
  }

  /** Safe to repeat: an approval that is retried marks the same repository again. */
  markApp(id: string, options: { phone?: boolean } = {}): void {
    this.db
      .prepare("UPDATE repositories SET app_template = 1, phone_app = ? WHERE id = ?")
      .run(options.phone === false ? 0 : 1, id);
  }

  close(): void {
    this.db.close();
  }
}
