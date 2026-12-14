import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { reservedNames } from "../agents/reserved-names.ts";
import { addressProblem } from "../gateway/remote.ts";
import { addressToCall, isSupabase, storedAddress, supabaseProblem, supabaseTools } from "../gateway/supabase.ts";
import { open, seal } from "../secrets/crypto.ts";
import { openDatabase } from "./database.ts";
import { SecretsNotConfiguredError } from "./jobs.ts";
import { tokenValue } from "./tokens.ts";

const name = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]{0,30}$/, "A name is lowercase letters, numbers and dashes, starting with a letter")
  .refine((value) => !reservedNames.has(value), "Copilot already uses this name. Choose another.");

export const connectionInput = z
  .object({
    name,
    url: z
      .string()
      .trim()
      .max(2_000)
      .superRefine((value, context) => {
        const problem = addressProblem(value) ?? supabaseProblem(value);

        if (problem) {
          context.addIssue({ code: "custom", message: problem });
        }
      }),
    token: tokenValue.optional(),
    allowChanges: z.boolean().optional(),
  })
  .strict();

export const toolInfo = z.object({ name: z.string(), description: z.string(), readOnly: z.boolean() });
export type ToolInfo = z.infer<typeof toolInfo>;

export type Connection = {
  id: string;
  name: string;
  url: string;
  auth: "token" | "none" | "oauth";
  // The service has ended the browser sign-in: the person has to make it again.
  signInNeeded: boolean;
  // A Supabase address, whose server the factory can ask to stay read-only; allowChanges stops it asking.
  supabase: boolean;
  allowChanges: boolean;
  tools: ToolInfo[];
  hint: string;
  createdAt: number;
};

/** A connection as a repository has it: with the tools ticked there. */
export type RepositoryChoice = Connection & { allowed: string[] };

export type Choice = { connectionId: string; tools: string[] };

/** The tools a job may call. A Supabase project that does not allow changes gets reading tools only. */
export function usableTools(connection: RepositoryChoice): Set<string> {
  return new Set(
    connection.supabase && !connection.allowChanges
      ? connection.allowed.filter((tool) => supabaseTools.has(tool))
      : connection.allowed,
  );
}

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
const columns = `c.id, c.name, c.url, c.sealed_token <> '' AS hasToken,
  EXISTS (SELECT 1 FROM mcp_oauth o WHERE o.connection_id = c.id AND o.sealed_access <> '') AS signedIn,
  EXISTS (SELECT 1 FROM mcp_oauth o WHERE o.connection_id = c.id AND o.needs_sign_in = 1) AS signInNeeded,
  c.allow_changes AS allowChanges, c.tools, c.hint, c.created_at AS createdAt`;
const connectionRow = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  hasToken: z.number(),
  signedIn: z.number(),
  signInNeeded: z.number(),
  allowChanges: z.number(),
  tools: z.string(),
  hint: z.string(),
  createdAt: z.number().int(),
});
const choiceRow = z.object({ repository_id: z.string(), tools: z.string() });
const callRow = z.object({
  at: z.number().int(),
  connection: z.string(),
  tool: z.string(),
  status: z.enum(["ok", "refused", "failed"]),
});

function toConnection(row: unknown): Connection {
  const { hasToken, signedIn, signInNeeded, allowChanges, tools, ...found } = connectionRow.parse(row);

  return {
    ...found,
    supabase: isSupabase(found.url),
    auth: signedIn ? "oauth" : hasToken ? "token" : "none",
    signInNeeded: signInNeeded === 1,
    allowChanges: allowChanges === 1,
    tools: z.array(toolInfo).parse(JSON.parse(tools)),
  };
}

export class ConnectionStore {
  private readonly db: DatabaseSync;
  private readonly secretKey: Buffer | undefined;

  constructor(path: string, options: { secretKey?: Buffer } = {}) {
    this.db = openDatabase(path);
    this.secretKey = options.secretKey;
  }

  list(): Connection[] {
    return this.db.prepare(`SELECT ${columns} FROM mcp_connections c ORDER BY c.name`).all().map(toConnection);
  }

  add(input: z.input<typeof connectionInput>): Connection {
    const data = connectionInput.parse(input);
    const { token } = data;

    if (token && !this.secretKey) {
      throw new SecretsNotConfiguredError();
    }

    const id = randomUUID();
    const added = this.db
      .prepare(`
      INSERT OR IGNORE INTO mcp_connections
        (id, name, url, project_ref, sealed_token, hint, allow_changes, created_at)
      VALUES (?, ?, ?, '', ?, ?, ?, ?)
    `)
      .run(
        id,
        data.name,
        storedAddress(data.url),
        token ? seal(this.secretKey!, token, `connection:${id}`) : "",
        token?.slice(-4) ?? "",
        data.allowChanges && isSupabase(data.url) ? 1 : 0,
        Date.now(),
      );

    if (Number(added.changes) !== 1) {
      throw new ConnectionExistsError();
    }

    return this.get(id);
  }

  get(id: string): Connection {
    const row = this.db.prepare(`SELECT ${columns} FROM mcp_connections c WHERE c.id = ?`).get(id);

    if (!row) {
      throw new ConnectionNotFoundError();
    }

    return toConnection(row);
  }

  find(name: string): Connection | null {
    const row = this.db.prepare(`SELECT ${columns} FROM mcp_connections c WHERE c.name = ?`).get(name);

    return row ? toConnection(row) : null;
  }

  remove(id: string): void {
    if (Number(this.db.prepare("DELETE FROM mcp_connections WHERE id = ?").run(id).changes) !== 1) {
      throw new ConnectionNotFoundError();
    }
  }

  /** A tool the server stops offering is unticked: if the name comes back it may mean something else. */
  saveTools(id: string, tools: ToolInfo[]): void {
    const offered = z.array(toolInfo).parse(tools);
    const names = new Set(offered.map((tool) => tool.name));

    this.transaction(() => {
      const saved = this.db
        .prepare("UPDATE mcp_connections SET tools = ? WHERE id = ?")
        .run(JSON.stringify(offered), id);

      if (Number(saved.changes) !== 1) {
        throw new ConnectionNotFoundError();
      }

      const rows = this.db.prepare("SELECT repository_id, tools FROM repository_connections WHERE connection_id = ?");

      for (const row of rows.all(id)) {
        const { repository_id: repository, tools: ticked } = choiceRow.parse(row);
        const kept = z
          .array(z.string())
          .parse(JSON.parse(ticked))
          .filter((tool) => names.has(tool));

        if (kept.length) {
          this.db
            .prepare("UPDATE repository_connections SET tools = ? WHERE repository_id = ? AND connection_id = ?")
            .run(JSON.stringify(kept), repository, id);
        } else {
          this.db
            .prepare("DELETE FROM repository_connections WHERE repository_id = ? AND connection_id = ?")
            .run(repository, id);
        }
      }
    });
  }

  /**
   * Going back to reading only ends a browser sign-in made while changes were allowed, and any on its way: its token
   * can still write. The row stays so that its version never starts again.
   */
  private endSignIn(connectionId: string): void {
    this.db
      .prepare(`
      UPDATE mcp_oauth SET sealed_access = '', sealed_refresh = '', version = version + 1, needs_sign_in = 0,
        locked_until = 0
      WHERE connection_id = ?
    `)
      .run(connectionId);
    this.db.prepare("DELETE FROM mcp_sign_ins WHERE connection_id = ?").run(connectionId);
  }

  /**
   * Allowing changes unticks the connection everywhere: a tool ticked while it could only read, such as one that runs
   * SQL, must not start writing without being chosen again.
   */
  setAllowChanges(id: string, allow: boolean): void {
    this.transaction(() => {
      const found = this.get(id);

      if (!found.supabase) {
        throw new ConnectionNotFoundError();
      }

      this.db.prepare("UPDATE mcp_connections SET allow_changes = ? WHERE id = ?").run(allow ? 1 : 0, id);

      if (!allow && found.allowChanges) {
        this.endSignIn(id);
      }

      if (allow && !found.allowChanges) {
        this.db.prepare("DELETE FROM repository_connections WHERE connection_id = ?").run(id);
        this.db
          .prepare("UPDATE mcp_connections SET tools = ? WHERE id = ?")
          .run(JSON.stringify(found.tools.map((tool) => ({ ...tool, readOnly: false }))), id);
      }
    });
  }

  private transaction(change: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");

    try {
      change();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** The connections with at least one tool ticked for the repository. */
  forRepository(repositoryId: string): RepositoryChoice[] {
    return this.db
      .prepare(`
      SELECT ${columns}, r.tools AS allowed
      FROM repository_connections r JOIN mcp_connections c ON c.id = r.connection_id
      WHERE r.repository_id = ? ORDER BY c.name
    `)
      .all(repositoryId)
      .map((row) => ({
        ...toConnection(row),
        allowed: z.array(z.string()).parse(JSON.parse(z.object({ allowed: z.string() }).parse(row).allowed)),
      }));
  }

  /** Replaces what is on for the repository. Only tools the connection has can be ticked. */
  setForRepository(repositoryId: string, choices: Choice[]): void {
    const rows = choices.map(({ connectionId, tools }) => {
      const known = new Set(this.get(connectionId).tools.map((tool) => tool.name));

      return { connectionId, tools: tools.filter((tool) => known.has(tool)) };
    });

    this.transaction(() => {
      this.db.prepare("DELETE FROM repository_connections WHERE repository_id = ?").run(repositoryId);
      const insert = this.db.prepare(
        "INSERT OR REPLACE INTO repository_connections (repository_id, connection_id, tools) VALUES (?, ?, ?)",
      );

      for (const { connectionId, tools } of rows) {
        if (tools.length) {
          insert.run(repositoryId, connectionId, JSON.stringify(tools));
        }
      }
    });
  }

  /** The server's address and the token. For the gateway and for listing tools: it never goes to a person or a job. */
  secret(name: string): { url: string; token: string | null } | null {
    const row = this.db
      .prepare(`SELECT ${columns}, c.sealed_token AS sealed FROM mcp_connections c WHERE c.name = ?`)
      .get(name);

    if (!row) {
      return null;
    }

    const { id, url: stored, allowChanges } = toConnection(row);
    const url = addressToCall(stored, allowChanges);
    const { sealed } = z.object({ sealed: z.string() }).parse(row);

    if (!sealed) {
      return { url, token: null };
    }

    if (!this.secretKey) {
      throw new SecretsNotConfiguredError();
    }

    return { url, token: open(this.secretKey, sealed, `connection:${id}`) };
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
      // Uses of protected secrets are listed here too, under names in capitals; they have a limit of their own.
      .prepare("SELECT COUNT(*) AS n FROM mcp_calls WHERE job_id = ? AND generation = ? AND connection GLOB '[a-z]*'")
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
