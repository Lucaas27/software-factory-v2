import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { standInFor } from "../secrets/stand-in.ts";
import { openDatabase } from "./database.ts";
import { openEnvironment } from "./environment.ts";

export type Swap = { name: string; standIn: string; real: string; hosts: string[]; inBody: boolean };

export type ProtectedCall = {
  jobId: string;
  generation: number;
  name: string;
  request: string;
  status: "ok" | "refused" | "failed";
};

// Per attempt, as for connections: past it, one job could push everyone's earlier uses out of the log.
const maxLogged = 500;
const attemptRow = z.object({ jobId: z.string(), generation: z.number().int() });

/** What the proxy reads: a running attempt's protected secrets, and the log of their use. */
export class ProtectedStore {
  private readonly db: DatabaseSync;
  private readonly secretKey: Buffer;

  constructor(path: string, options: { secretKey: Buffer }) {
    this.db = openDatabase(path);
    this.secretKey = options.secretKey;
  }

  /** Null unless the attempt is running: an ended or expired one gets nothing swapped. */
  access(attemptId: string, now = Date.now()): { jobId: string; generation: number; swaps: Swap[] } | null {
    const found = this.db
      .prepare(`
      SELECT job_id AS jobId, generation FROM job_attempts
      WHERE id = ? AND state IN ('claimed', 'working', 'waiting', 'verifying') AND lease_expires_at > ?
    `)
      .get(attemptId, now);

    if (!found) {
      return null;
    }

    const attempt = attemptRow.parse(found);
    const swaps = openEnvironment(this.db, this.secretKey, attempt.jobId).flatMap(({ name, value, protection }) =>
      protection
        ? [{ name, real: value, standIn: standInFor(this.secretKey, attemptId, name, value), ...protection }]
        : [],
    );

    return { ...attempt, swaps };
  }

  /** Kept with the job's connection calls; a secret's name is in capitals, which a connection's never is. */
  log(call: ProtectedCall): void {
    const { n } = z
      .object({ n: z.number() })
      .parse(
        this.db
          .prepare(
            "SELECT COUNT(*) AS n FROM mcp_calls WHERE job_id = ? AND generation = ? AND connection GLOB '[A-Z]*'",
          )
          .get(call.jobId, call.generation),
      );

    if (n > maxLogged) {
      return;
    }

    // The one row past the limit says that the rest are not listed.
    const full = n === maxLogged;
    this.db
      .prepare("INSERT INTO mcp_calls (job_id, generation, connection, tool, status, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(
        call.jobId,
        call.generation,
        call.name,
        full ? "(call limit reached)" : call.request.slice(0, 100),
        full ? "refused" : call.status,
        Date.now(),
      );
  }

  close(): void {
    this.db.close();
  }
}
