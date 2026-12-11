import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  RepositoryConflictError,
  listRepositoriesInput,
  repositoryChecks,
  repositoryId,
  repositoryPlaybook,
  repositoryInput,
  type ListRepositoriesInput,
  type Repository,
  type RepositoryInput,
  type RepositoryPage,
} from "../repositories/model.ts";
import { deliveryMode } from "../delivery/policy.ts";
import { openDatabase } from "./database.ts";

const repositoryRow = z.object({
  id: repositoryId,
  provider: repositoryInput.shape.provider,
  owner: z.string(),
  name: z.string(),
  default_branch: z.string(),
  created_at: z.iso.datetime(),
  delivery_mode: deliveryMode.nullable(),
  enabled: z.number().int().min(0).max(1),
  checks: z.string().default("[]"),
  playbook: z.string().default(""),
});

function toRepository(value: unknown): Repository {
  const row = repositoryRow.parse(value);

  return {
    id: row.id,
    provider: row.provider,
    owner: row.owner,
    name: row.name,
    defaultBranch: row.default_branch,
    createdAt: row.created_at,
    deliveryMode: row.delivery_mode,
    enabled: row.enabled === 1,
    checks: parseChecks(row.checks),
    playbook: row.playbook,
  };
}

function parseChecks(value: string): string[] {
  try {
    return repositoryChecks.parse(JSON.parse(value));
  } catch {
    return [];
  }
}

export class RepositoryStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  create(input: RepositoryInput): Repository {
    const data = repositoryInput.parse(input);
    const repository: Repository = {
      ...data,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      deliveryMode: null,
      enabled: true,
      checks: [],
      playbook: "",
    };
    const result = this.db.prepare(`
      INSERT INTO repositories (id, provider, owner, name, default_branch, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (provider, owner, name) DO NOTHING
    `).run(
      repository.id,
      repository.provider,
      repository.owner,
      repository.name,
      repository.defaultBranch,
      repository.createdAt,
    );

    if (result.changes === 0) {
      throw new RepositoryConflictError();
    }

    return repository;
  }

  ensure(input: RepositoryInput): Repository {
    const data = repositoryInput.parse(input);
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const existing = this.db.prepare(`
        SELECT * FROM repositories WHERE provider = ? AND owner = ? AND name = ?
      `).get(data.provider, data.owner, data.name);
      const repository = existing ? toRepository(existing) : this.create(data);

      if (repository.defaultBranch !== data.defaultBranch) {
        throw new RepositoryConflictError();
      }

      this.db.exec("COMMIT");

      return repository;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Sets the repository's delivery mode, or null to follow the global default. */
  setDeliveryMode(id: string, mode: z.infer<typeof deliveryMode> | null): Repository {
    const value = deliveryMode.nullable().parse(mode);
    const row = this.db.prepare("UPDATE repositories SET delivery_mode = ? WHERE id = ? RETURNING *")
      .get(value, repositoryId.parse(id));

    if (!row) {
      throw new Error("Repository not found");
    }

    return toRepository(row);
  }

  /** Replaces the instructions every job in this repository reads. Empty removes them. */
  setPlaybook(id: string, playbook: string): Repository {
    const value = repositoryPlaybook.parse(playbook).trim();
    const row = this.db.prepare("UPDATE repositories SET playbook = ? WHERE id = ? RETURNING *")
      .get(value, repositoryId.parse(id));

    if (!row) {
      throw new Error("Repository not found");
    }

    return toRepository(row);
  }

  /** Replaces the commands that must pass before a job reaches Review. */
  setChecks(id: string, checks: readonly string[]): Repository {
    const value = repositoryChecks.parse(checks);
    const row = this.db.prepare("UPDATE repositories SET checks = ? WHERE id = ? RETURNING *")
      .get(JSON.stringify(value), repositoryId.parse(id));

    if (!row) {
      throw new Error("Repository not found");
    }

    return toRepository(row);
  }

  /** Shows or hides the repository in the dashboard's dropdown. Its jobs and history are kept. */
  setEnabled(id: string, enabled: boolean): Repository {
    const row = this.db.prepare("UPDATE repositories SET enabled = ? WHERE id = ? RETURNING *")
      .get(z.boolean().parse(enabled) ? 1 : 0, repositoryId.parse(id));

    if (!row) {
      throw new Error("Repository not found");
    }

    return toRepository(row);
  }

  find(input: RepositoryInput): Repository | null {
    const data = repositoryInput.parse(input);
    const row = this.db.prepare("SELECT * FROM repositories WHERE provider = ? AND owner = ? AND name = ?")
      .get(data.provider, data.owner, data.name);

    return row ? toRepository(row) : null;
  }

  get(id: string): Repository | null {
    const row = this.db.prepare("SELECT * FROM repositories WHERE id = ?").get(repositoryId.parse(id));

    return row ? toRepository(row) : null;
  }

  list(): Repository[] {
    return this.db.prepare(`
      SELECT * FROM repositories ORDER BY provider, owner COLLATE NOCASE, name COLLATE NOCASE, id
    `).all().map(toRepository);
  }

  listPage(input: ListRepositoriesInput = {}): RepositoryPage {
    const { limit, cursor } = listRepositoriesInput.parse(input);
    const rows = cursor
      ? this.db.prepare(`
          SELECT * FROM repositories WHERE id > ? ORDER BY id LIMIT ?
        `).all(cursor, limit + 1)
      : this.db.prepare(`
          SELECT * FROM repositories ORDER BY id LIMIT ?
        `).all(limit + 1);
    const repositories = rows.slice(0, limit).map(toRepository);

    return {
      repositories,
      nextCursor: rows.length > limit ? repositories.at(-1)!.id : null,
    };
  }

  close(): void {
    this.db.close();
  }
}
