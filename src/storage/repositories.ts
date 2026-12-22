import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { deliveryMode } from "../delivery/policy.ts";
import { agentChoice } from "../jobs/model.ts";
import {
  type ListRepositoriesInput,
  listRepositoriesInput,
  type Repository,
  RepositoryConflictError,
  type RepositoryInput,
  type RepositoryPage,
  repositoryChecks,
  repositoryId,
  repositoryInput,
  repositoryPlaybook,
} from "../repositories/model.ts";
import { inTransaction, openDatabase } from "./database.ts";
import { switchOffLeads } from "./settings.ts";

const repositoryRow = z.object({
  id: repositoryId,
  provider: repositoryInput.shape.provider,
  owner: z.string(),
  name: z.string(),
  default_branch: z.string(),
  created_at: z.iso.datetime(),
  delivery_mode: deliveryMode.nullable(),
  enabled: z.number().int().min(0).max(1),
  auto_release: z.number().int().min(0).max(1).default(0),
  checks: z.string().default("[]"),
  playbook: z.string().default(""),
  lead_enabled: z.number().int().min(0).max(1).default(0),
  lead_provider: z.string().nullable().default(null),
  lead_model: z.string().nullable().default(null),
  lead_effort: z.string().nullable().default(null),
});

type LeadAgentRow = { lead_provider: string | null; lead_model: string | null; lead_effort: string | null };

export function leadAgentOf(row: LeadAgentRow): Repository["leadAgent"] {
  return row.lead_provider
    ? agentChoice.parse({
        provider: row.lead_provider,
        ...(row.lead_model ? { model: row.lead_model } : {}),
        ...(row.lead_effort ? { effort: row.lead_effort } : {}),
      })
    : null;
}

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
    autoRelease: row.auto_release === 1,
    checks: parseChecks(row.checks),
    playbook: row.playbook,
    lead: row.lead_enabled === 1,
    leadAgent: leadAgentOf(row),
  };
}

function parseChecks(value: string): string[] {
  try {
    return repositoryChecks.parse(JSON.parse(value));
  } catch {
    return [];
  }
}

export class RepositoryBusyError extends Error {
  constructor(count: number) {
    super(`This repository has ${count} unfinished job${count === 1 ? "" : "s"}. Finish or stop them first.`);
    this.name = "RepositoryBusyError";
  }
}

export class AppRepositoryAutoReleaseError extends Error {
  constructor() {
    super("An app repository is released from Slack when you tap Release, so automatic releases cannot be turned on.");
    this.name = "AppRepositoryAutoReleaseError";
  }
}

export class RepositoryRemovedError extends Error {
  constructor() {
    super("This repository was removed. Add it again first.");
    this.name = "RepositoryRemovedError";
  }
}

/** Reads on the caller's connection, so the check is part of the caller's transaction. */
export function assertNotRemoved(db: DatabaseSync, id: string): void {
  if (db.prepare("SELECT 1 FROM repositories WHERE id = ? AND removed = 1").get(id)) {
    throw new RepositoryRemovedError();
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
      autoRelease: false,
      checks: [],
      playbook: "",
      lead: false,
      leadAgent: null,
    };
    const result = this.db
      .prepare(`
      INSERT INTO repositories (id, provider, owner, name, default_branch, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (provider, owner, name) DO NOTHING
    `)
      .run(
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

  /**
   * Take a repository out of the factory. Refused while it has unfinished jobs. Its finished jobs and goals are
   * archived and nothing is deleted; adding it again brings the same repository back.
   */
  remove(id: string): void {
    const value = repositoryId.parse(id);
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const { count } = z.object({ count: z.number().int() }).parse(
        this.db
          .prepare(`
        SELECT COUNT(*) AS count FROM jobs
        WHERE repository_id = ? AND state NOT IN ('done', 'failed', 'stopped', 'interrupted')
      `)
          .get(value),
      );

      if (count) {
        throw new RepositoryBusyError(count);
      }

      this.db.prepare("UPDATE repositories SET removed = 1 WHERE id = ?").run(value);
      this.db.prepare("DELETE FROM repository_secrets WHERE repository_id = ?").run(value);
      this.db.prepare("UPDATE jobs SET archived = 1 WHERE repository_id = ?").run(value);
      this.db
        .prepare(`
        UPDATE goals SET archived = 1, state = CASE WHEN state = 'draft' THEN 'cancelled' ELSE state END
        WHERE repository_id = ?
      `)
        .run(value);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  ensure(input: RepositoryInput): Repository {
    const data = repositoryInput.parse(input);
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const existing = this.db
        .prepare(`
        SELECT * FROM repositories WHERE provider = ? AND owner = ? AND name = ?
      `)
        .get(data.provider, data.owner, data.name);
      if (existing && z.object({ removed: z.number() }).parse(existing).removed) {
        this.db
          .prepare("UPDATE repositories SET removed = 0, enabled = 1, default_branch = ? WHERE id = ?")
          .run(data.defaultBranch, toRepository(existing).id);
      }

      const repository = existing ? this.get(toRepository(existing).id)! : this.create(data);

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
    const row = inTransaction(this.db, () => {
      this.db.prepare("UPDATE repositories SET delivery_mode = ? WHERE id = ?").run(value, repositoryId.parse(id));
      switchOffLeads(this.db);

      return this.db.prepare("SELECT * FROM repositories WHERE id = ?").get(id);
    });

    if (!row) {
      throw new Error("Repository not found");
    }

    return toRepository(row);
  }

  /** Turns automatic releases on or off. An app repository only releases on the owner's tap, so it cannot turn it on. */
  setAutoRelease(id: string, autoRelease: boolean): Repository {
    const isApp = this.db
      .prepare("SELECT 1 FROM repositories WHERE id = ? AND app_template = 1")
      .get(repositoryId.parse(id));

    if (autoRelease && isApp) {
      throw new AppRepositoryAutoReleaseError();
    }

    const row = this.db
      .prepare("UPDATE repositories SET auto_release = ? WHERE id = ? RETURNING *")
      .get(autoRelease ? 1 : 0, repositoryId.parse(id));

    if (!row) {
      throw new Error("Repository not found");
    }

    return toRepository(row);
  }

  /** Whether the repository started from the app template. */
  isApp(id: string): boolean {
    return (
      this.db.prepare("SELECT 1 FROM repositories WHERE id = ? AND app_template = 1 AND removed = 0").get(id) !==
      undefined
    );
  }

  /** Whether the app has a phone app. False for a web-only product, and for a repository that is not an app. */
  hasPhoneApp(id: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM repositories WHERE id = ? AND app_template = 1 AND phone_app = 1 AND removed = 0")
        .get(id) !== undefined
    );
  }

  /** The repositories that release by themselves. */
  autoReleasing(): Repository[] {
    return this.db
      .prepare(
        "SELECT * FROM repositories WHERE auto_release = 1 AND enabled = 1 AND app_template = 0 ORDER BY created_at",
      )
      .all()
      .map(toRepository);
  }

  /** Replaces the instructions every job in this repository reads. Empty removes them. */
  setPlaybook(id: string, playbook: string): Repository {
    const value = repositoryPlaybook.parse(playbook).trim();
    const row = this.db
      .prepare("UPDATE repositories SET playbook = ? WHERE id = ? RETURNING *")
      .get(value, repositoryId.parse(id));

    if (!row) {
      throw new Error("Repository not found");
    }

    return toRepository(row);
  }

  /** Replaces the commands that must pass before a job reaches Review. */
  setChecks(id: string, checks: readonly string[]): Repository {
    const value = repositoryChecks.parse(checks);
    const row = this.db
      .prepare("UPDATE repositories SET checks = ? WHERE id = ? RETURNING *")
      .get(JSON.stringify(value), repositoryId.parse(id));

    if (!row) {
      throw new Error("Repository not found");
    }

    return toRepository(row);
  }

  /** Shows or hides the repository in the dashboard's dropdown. Its jobs and history are kept. */
  setEnabled(id: string, enabled: boolean): Repository {
    const row = this.db
      .prepare("UPDATE repositories SET enabled = ? WHERE id = ? RETURNING *")
      .get(z.boolean().parse(enabled) ? 1 : 0, repositoryId.parse(id));

    if (!row) {
      throw new Error("Repository not found");
    }

    return toRepository(row);
  }

  find(input: RepositoryInput): Repository | null {
    const data = repositoryInput.parse(input);
    const row = this.db
      .prepare("SELECT * FROM repositories WHERE provider = ? AND owner = ? AND name = ? AND removed = 0")
      .get(data.provider, data.owner, data.name);

    return row ? toRepository(row) : null;
  }

  /** Repositories from when Bitbucket was supported are kept for their history, but cannot be used. */
  get(id: string): Repository | null {
    const row = this.db
      .prepare("SELECT * FROM repositories WHERE id = ? AND provider = 'github'")
      .get(repositoryId.parse(id));

    return row ? toRepository(row) : null;
  }

  list(): Repository[] {
    return this.db
      .prepare(`
      SELECT * FROM repositories WHERE removed = 0 ORDER BY provider, owner COLLATE NOCASE, name COLLATE NOCASE, id
    `)
      .all()
      .map(toRepository);
  }

  listPage(input: ListRepositoriesInput = {}): RepositoryPage {
    const { limit, cursor } = listRepositoriesInput.parse(input);
    const rows = cursor
      ? this.db
          .prepare(`
          SELECT * FROM repositories WHERE removed = 0 AND id > ? ORDER BY id LIMIT ?
        `)
          .all(cursor, limit + 1)
      : this.db
          .prepare(`
          SELECT * FROM repositories WHERE removed = 0 ORDER BY id LIMIT ?
        `)
          .all(limit + 1);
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
