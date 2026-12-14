import type { DatabaseSync } from "node:sqlite";

/** How the message begins when work was not pushed because a commit holds a secret. */
export const secretRefusal = "Not pushed: a commit holds the value of";

export type Undelivered = { generation: number; headSha: string | null; holdsSecret: boolean };

/**
 * The job's latest delivery, when it failed and no agent has worked on the job since, so its commits are still exactly
 * what the job has to show. Attempts that only tried delivery again do not count as work.
 */
export function undeliveredWork(db: DatabaseSync, jobId: string): Undelivered | undefined {
  const row = db
    .prepare(`
    SELECT generation, status, head_sha AS headSha, detail FROM job_deliveries
    WHERE job_id = ? ORDER BY generation DESC LIMIT 1
  `)
    .get(jobId);

  if (row?.status !== "failed") {
    return undefined;
  }

  const workedSince = db
    .prepare("SELECT 1 FROM job_attempts WHERE job_id = ? AND generation > ? AND redelivery = 0 LIMIT 1")
    .get(jobId, Number(row.generation));

  return workedSince
    ? undefined
    : {
        generation: Number(row.generation),
        headSha: typeof row.headSha === "string" ? row.headSha : null,
        holdsSecret: String(row.detail).startsWith(secretRefusal),
      };
}
