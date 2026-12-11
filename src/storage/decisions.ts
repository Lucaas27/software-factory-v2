import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { agentDecisions, type KnowledgeEntry, knowledgeText } from "../knowledge/decisions.ts";
import { openDatabase } from "./database.ts";

export type Decision = KnowledgeEntry & {
  id: number;
  repositoryId: string;
  jobId: string | null;
  author: "agent" | "you";
  archived: boolean;
};

/** What a person writes on the Reference page. A note keeps its text in `decision`. */
export const personEntry = z
  .object({
    repositoryId: z.string().uuid(),
    kind: z.enum(["decision", "note"]),
    title: z.string().trim().min(1).max(200),
    context: z.string().trim().max(2_000).default(""),
    decision: z.string().trim().min(1).max(4_000),
    consequences: z.string().trim().max(2_000).default(""),
  })
  .strict();

const row = z.object({
  id: z.number(),
  repository_id: z.string(),
  job_id: z.string().nullable(),
  kind: z.enum(["decision", "note"]),
  author: z.enum(["agent", "you"]),
  title: z.string(),
  context: z.string(),
  decision: z.string(),
  consequences: z.string(),
  archived: z.number(),
  created_at: z.number(),
});

function toDecision(value: unknown): Decision {
  const parsed = row.parse(value);
  return {
    id: parsed.id,
    repositoryId: parsed.repository_id,
    jobId: parsed.job_id,
    kind: parsed.kind,
    author: parsed.author,
    title: parsed.title,
    context: parsed.context,
    decision: parsed.decision,
    consequences: parsed.consequences,
    archived: parsed.archived === 1,
    createdAt: parsed.created_at,
  };
}

export class DecisionStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  list(input: { repositoryId?: string; archived?: boolean; limit?: number } = {}): Decision[] {
    const repositoryId = input.repositoryId === undefined ? null : z.string().uuid().parse(input.repositoryId);
    const limit = z
      .number()
      .int()
      .min(1)
      .max(500)
      .parse(input.limit ?? 200);
    const rows = this.db
      .prepare(`
      SELECT * FROM decisions
      WHERE archived = ? ${repositoryId ? "AND repository_id = ?" : ""}
      ORDER BY id DESC LIMIT ?
    `)
      .all(input.archived ? 1 : 0, ...(repositoryId ? [repositoryId] : []), limit);

    return rows.map(toDecision);
  }

  get(id: number): Decision | null {
    const found = this.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id);
    return found ? toDecision(found) : null;
  }

  add(input: z.input<typeof personEntry>, now = Date.now()): Decision {
    const entry = personEntry.parse(input);
    const result = this.db
      .prepare(`
      INSERT INTO decisions (repository_id, job_id, kind, author, title, context, decision, consequences, created_at)
      VALUES (?, NULL, ?, 'you', ?, ?, ?, ?, ?)
    `)
      .run(
        entry.repositoryId,
        entry.kind,
        entry.title,
        entry.kind === "note" ? "" : entry.context,
        entry.decision,
        entry.kind === "note" ? "" : entry.consequences,
        now,
      );

    return this.get(Number(result.lastInsertRowid))!;
  }

  /** Archived entries stay on the Reference page under Archived but agents no longer read them. */
  setArchived(id: number, archived: boolean): Decision | null {
    this.db.prepare("UPDATE decisions SET archived = ? WHERE id = ?").run(archived ? 1 : 0, id);
    return this.get(id);
  }

  close(): void {
    this.db.close();
  }
}

/** Records an agent's decisions for its job. Called inside the report transaction. */
export function recordAgentDecisions(
  db: DatabaseSync,
  job: { id: string; repositoryId: string },
  input: unknown,
  now: number,
): number {
  const decisions = agentDecisions.parse(input);
  const insert = db.prepare(`
    INSERT INTO decisions (repository_id, job_id, kind, author, title, context, decision, consequences, created_at)
    VALUES (?, ?, 'decision', 'agent', ?, ?, ?, ?, ?)
  `);

  // A newer agent entry replaces an agent's older one with the same title. A person's entries are never touched.
  const replace = db.prepare(`
    UPDATE decisions SET archived = 1
    WHERE repository_id = ? AND author = 'agent' AND archived = 0 AND lower(title) = lower(?)
  `);

  decisions.forEach((decision, index) => {
    replace.run(job.repositoryId, decision.title);
    insert.run(
      job.repositoryId,
      job.id,
      decision.title,
      decision.context,
      decision.decision,
      decision.consequences,
      now + index,
    );
  });

  return decisions.length;
}

/** What the next job in a repository reads. */
export function repositoryKnowledge(db: DatabaseSync, repositoryId: string): string {
  const rows = db
    .prepare(`
    SELECT * FROM decisions WHERE repository_id = ? AND archived = 0 ORDER BY id DESC LIMIT 200
  `)
    .all(repositoryId);

  return knowledgeText(rows.map(toDecision));
}
