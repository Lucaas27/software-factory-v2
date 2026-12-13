import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { projectRef } from "../gateway/supabase.ts";
import { open, seal } from "../secrets/crypto.ts";
import { openDatabase } from "./database.ts";
import { SecretsNotConfiguredError } from "./jobs.ts";
import { tokenValue } from "./tokens.ts";

export const connectionInput = z
  .object({
    name: z
      .string()
      .trim()
      .regex(/^[a-z][a-z0-9-]{0,30}$/, "A name is lowercase letters, numbers and dashes, starting with a letter"),
    projectRef,
    token: tokenValue,
  })
  .strict();

export type Connection = { id: string; name: string; projectRef: string; hint: string; createdAt: number };

export type ConnectionCall = { at: number; connection: string; tool: string; status: "ok" | "refused" | "failed" };

export class ConnectionExistsError extends Error {
  constructor() {
    super("A connection with this name already exists");
    this.name = "ConnectionExistsError";
  }
}

export class ConnectionNotFoundError extends Error {
  constructor() {
    super("Connection not found");
    this.name = "ConnectionNotFoundError";
  }
}

const maxCalls = 5_000;
const columns = "c.id, c.name, c.project_ref AS projectRef, c.hint, c.created_at AS createdAt";
const connectionRow = z.object({
  id: z.string(),
  name: z.string(),
  projectRef: z.string(),
  hint: z.string(),
  createdAt: z.number().int(),
});
const callRow = z.object({
  at: z.number().int(),
  connection: z.string(),
  tool: z.string(),
  status: z.enum(["ok", "refused", "failed"]),
});

export class ConnectionStore {
  private readonly db: DatabaseSync;
  private readonly secretKey: Buffer | undefined;

  constructor(path: string, options: { secretKey?: Buffer } = {}) {
    this.db = openDatabase(path);
    this.secretKey = options.secretKey;
  }

  list(): Connection[] {
    return this.db
      .prepare(`SELECT ${columns} FROM mcp_connections c ORDER BY c.name`)
      .all()
      .map((row) => connectionRow.parse(row));
  }

  add(input: z.input<typeof connectionInput>): Connection {
    const { name, projectRef: ref, token } = connectionInput.parse(input);

    if (!this.secretKey) {
      throw new SecretsNotConfiguredError();
    }

    const id = randomUUID();
    const added = this.db
      .prepare(`
      INSERT OR IGNORE INTO mcp_connections (id, name, project_ref, sealed_token, hint, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
      .run(id, name, ref, seal(this.secretKey, token, `connection:${id}`), token.slice(-4), Date.now());

    if (Number(added.changes) !== 1) {
      throw new ConnectionExistsError();
    }

    return this.list().find((item) => item.id === id)!;
  }

  remove(id: string): void {
    if (Number(this.db.prepare("DELETE FROM mcp_connections WHERE id = ?").run(id).changes) !== 1) {
      throw new ConnectionNotFoundError();
    }
  }

  forRepository(repositoryId: string): Connection[] {
    return this.db
      .prepare(`
      SELECT ${columns} FROM repository_connections r JOIN mcp_connections c ON c.id = r.connection_id
      WHERE r.repository_id = ? ORDER BY c.name
    `)
      .all(repositoryId)
      .map((row) => connectionRow.parse(row));
  }

  /** Replaces what is on for the repository. */
  setForRepository(repositoryId: string, connectionIds: string[]): void {
    const known = new Set(this.list().map((item) => item.id));

    if (connectionIds.some((id) => !known.has(id))) {
      throw new ConnectionNotFoundError();
    }

    this.db.exec("BEGIN IMMEDIATE");

    try {
      this.db.prepare("DELETE FROM repository_connections WHERE repository_id = ?").run(repositoryId);
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO repository_connections (repository_id, connection_id) VALUES (?, ?)",
      );

      for (const id of connectionIds) {
        insert.run(repositoryId, id);
      }

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** The address's project and the token. For the gateway only: it never goes to the dashboard or a job. */
  secret(name: string): { projectRef: string; token: string } | null {
    const row = this.db
      .prepare("SELECT id, project_ref AS projectRef, sealed_token AS sealed FROM mcp_connections WHERE name = ?")
      .get(name);

    if (!row) {
      return null;
    }

    if (!this.secretKey) {
      throw new SecretsNotConfiguredError();
    }

    const found = z.object({ id: z.string(), projectRef: z.string(), sealed: z.string() }).parse(row);

    return {
      projectRef: found.projectRef,
      token: open(this.secretKey, found.sealed, `connection:${found.id}`),
    };
  }

  /** What a pass for this attempt may reach, while the attempt is running and its lease holds. */
  access(attemptId: string, now = Date.now()): { jobId: string; generation: number; repositoryId: string } | null {
    const row = this.db
      .prepare(`
      SELECT a.job_id AS jobId, a.generation, j.repository_id AS repositoryId
      FROM job_attempts a JOIN jobs j ON j.id = a.job_id
      WHERE a.id = ? AND a.state IN ('claimed', 'working', 'waiting', 'verifying') AND a.lease_expires_at > ?
    `)
      .get(attemptId, now);

    return row
      ? z.object({ jobId: z.string(), generation: z.number().int(), repositoryId: z.string() }).parse(row)
      : null;
  }

  logCall(call: {
    jobId: string;
    generation: number;
    connection: string;
    tool: string;
    status: ConnectionCall["status"];
  }): void {
    this.db
      .prepare("INSERT INTO mcp_calls (job_id, generation, connection, tool, status, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(call.jobId, call.generation, call.connection, call.tool.slice(0, 100), call.status, Date.now());
    this.db.prepare(`DELETE FROM mcp_calls WHERE id <= (SELECT MAX(id) FROM mcp_calls) - ${maxCalls}`).run();
  }

  /** How many calls this attempt has on the log. */
  callsMade(jobId: string, generation: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM mcp_calls WHERE job_id = ? AND generation = ?")
      .get(jobId, generation);

    return z.object({ n: z.number() }).parse(row).n;
  }

  calls(jobId: string): ConnectionCall[] {
    return this.db
      .prepare("SELECT at, connection, tool, status FROM mcp_calls WHERE job_id = ? ORDER BY id DESC LIMIT 1000")
      .all(jobId)
      .map((row) => callRow.parse(row));
  }

  callCount(): number {
    return z.object({ n: z.number() }).parse(this.db.prepare("SELECT COUNT(*) AS n FROM mcp_calls").get()).n;
  }

  close(): void {
    this.db.close();
  }
}
