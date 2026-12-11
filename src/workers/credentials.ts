import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { openDatabase } from "../storage/database.ts";

const ENROLLMENT_LIFETIME_MS = 10 * 60 * 1_000;
const provider = z.enum(["claude", "codex", "copilot"]);
const providers = z
  .array(provider)
  .min(1)
  .max(3)
  .refine((values) => new Set(values).size === values.length);
export const enrollmentInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    providers,
  })
  .strict();
const enrollmentToken = z.string().regex(/^enroll_[A-Za-z0-9_-]{43}$/);
const workerToken = z.string().regex(/^worker_[A-Za-z0-9_-]{43}$/);
const workerRow = z.object({
  id: z.string().uuid(),
  name: z.string(),
  providers: z.string(),
});

export type WorkerIdentity = {
  id: string;
  name: string;
  providers: z.infer<typeof providers>;
};

export type WorkerSummary = WorkerIdentity & {
  status: "pending" | "active" | "expired" | "revoked";
  enrollmentExpiresAt: number;
};

export class EnrollmentRejectedError extends Error {
  constructor() {
    super("Worker enrollment is invalid, expired or already used");
    this.name = "EnrollmentRejectedError";
  }
}

export class WorkerAuthenticationError extends Error {
  constructor() {
    super("Worker authentication failed");
    this.name = "WorkerAuthenticationError";
  }
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function newToken(prefix: "enroll" | "worker"): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

function identity(value: unknown): WorkerIdentity {
  const row = workerRow.parse(value);

  return {
    id: row.id,
    name: row.name,
    providers: providers.parse(JSON.parse(row.providers)),
  };
}

export function authenticateWorker(db: DatabaseSync, input: unknown): WorkerIdentity | null {
  const parsed = workerToken.safeParse(input);

  if (!parsed.success) {
    return null;
  }

  const row = db
    .prepare(`
    SELECT id, name, providers FROM workers
    WHERE credential_hash = ? AND revoked_at IS NULL
  `)
    .get(hash(parsed.data));

  return row ? identity(row) : null;
}

export class WorkerCredentialStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    this.db = openDatabase(path);
    this.now = now;
  }

  issueEnrollment(input: z.input<typeof enrollmentInput>): {
    worker: WorkerIdentity;
    token: string;
    expiresAt: number;
  } {
    const data = enrollmentInput.parse(input);
    const worker: WorkerIdentity = { id: randomUUID(), ...data };
    const token = newToken("enroll");

    const expiresAt = this.transaction(() => {
      const now = this.clock();
      const expiresAt = now + ENROLLMENT_LIFETIME_MS;
      this.db
        .prepare(`
        INSERT INTO workers (id, name, providers, created_at)
        VALUES (?, ?, ?, ?)
      `)
        .run(worker.id, worker.name, JSON.stringify(worker.providers), now);
      this.db
        .prepare(`
        INSERT INTO worker_enrollments (token_hash, worker_id, expires_at)
        VALUES (?, ?, ?)
      `)
        .run(hash(token), worker.id, expiresAt);

      return expiresAt;
    });

    return { worker, token, expiresAt };
  }

  redeemEnrollment(input: string): { worker: WorkerIdentity; credential: string } {
    const parsed = enrollmentToken.safeParse(input);

    if (!parsed.success) {
      throw new EnrollmentRejectedError();
    }

    return this.transaction(() => {
      const now = this.clock();
      const row = this.db
        .prepare(`
        SELECT workers.id, workers.name, workers.providers
        FROM worker_enrollments
        JOIN workers ON workers.id = worker_enrollments.worker_id
        WHERE worker_enrollments.token_hash = ?
          AND worker_enrollments.expires_at > ?
          AND worker_enrollments.consumed_at IS NULL
          AND workers.revoked_at IS NULL
          AND workers.credential_hash IS NULL
      `)
        .get(hash(parsed.data), now);

      if (!row) {
        throw new EnrollmentRejectedError();
      }

      const worker = identity(row);
      const credential = newToken("worker");

      this.db.prepare("UPDATE workers SET credential_hash = ? WHERE id = ?").run(hash(credential), worker.id);
      this.db.prepare("UPDATE worker_enrollments SET consumed_at = ? WHERE token_hash = ?").run(now, hash(parsed.data));

      return { worker, credential };
    });
  }

  authenticate(input: string): WorkerIdentity | null {
    return authenticateWorker(this.db, input);
  }

  listPage(input: { limit?: number; cursor?: string } = {}): {
    workers: WorkerSummary[];
    nextCursor: string | null;
  } {
    const { limit, cursor } = z
      .object({
        limit: z.number().int().min(1).max(100).default(50),
        cursor: z.string().uuid().optional(),
      })
      .strict()
      .parse(input);
    const now = this.clock();
    const values = this.db
      .prepare(`
      SELECT workers.id, workers.name, workers.providers,
             workers.credential_hash IS NOT NULL AS has_credential,
             workers.revoked_at, worker_enrollments.expires_at
      FROM workers JOIN worker_enrollments ON worker_enrollments.worker_id = workers.id
      WHERE (? IS NULL OR workers.id > ?)
      ORDER BY workers.id LIMIT ?
    `)
      .all(cursor ?? null, cursor ?? null, limit + 1);
    const workers = values.slice(0, limit).map((value): WorkerSummary => {
      const row = workerRow
        .extend({
          has_credential: z.number().int().min(0).max(1),
          revoked_at: z.number().int().nullable(),
          expires_at: z.number().int(),
        })
        .parse(value);

      return {
        ...identity(row),
        status:
          row.revoked_at !== null
            ? "revoked"
            : row.has_credential === 1
              ? "active"
              : row.expires_at <= now
                ? "expired"
                : "pending",
        enrollmentExpiresAt: row.expires_at,
      };
    });

    return {
      workers,
      nextCursor: values.length > limit ? workers.at(-1)!.id : null,
    };
  }

  revoke(workerId: string): boolean {
    const id = z.string().uuid().parse(workerId);
    const now = this.clock();
    const result = this.db
      .prepare(`
      UPDATE workers SET revoked_at = ?, credential_hash = NULL
      WHERE id = ? AND revoked_at IS NULL
    `)
      .run(now, id);

    return result.changes === 1;
  }

  close(): void {
    this.db.close();
  }

  private clock(): number {
    return z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER - ENROLLMENT_LIFETIME_MS)
      .parse(this.now());
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const result = operation();
      this.db.exec("COMMIT");

      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
