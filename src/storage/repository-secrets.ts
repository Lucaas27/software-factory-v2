import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { open, seal } from "../secrets/crypto.ts";
import { environmentName, environmentValue, maxRepositorySecrets } from "../secrets/env.ts";
import { minProtectedLength, type Protection } from "../secrets/protect.ts";
import { openDatabase } from "./database.ts";
import { SecretsNotConfiguredError } from "./jobs.ts";
import { protectionColumns, protectionFrom } from "./protection.ts";

export class SecretLimitError extends Error {
  constructor() {
    super(`A repository holds at most ${maxRepositorySecrets} secrets`);
    this.name = "SecretLimitError";
  }
}

export class ProtectionTooShortError extends Error {
  constructor() {
    super(`A secret kept by the factory needs at least ${minProtectedLength} characters`);
    this.name = "ProtectionTooShortError";
  }
}

// Bound to the repository and name, so a copied ciphertext opens nowhere else.
const context = (repositoryId: string, name: string) => `repository:${repositoryId}:${name}`;
const sealedRow = z.object({ name: z.string(), sealed: z.string() });

/** The repository's secrets, opened. For the worker's claim and for masking; never for the dashboard. */
export function openRepositorySecrets(db: DatabaseSync, key: Buffer | undefined, repositoryId: string) {
  const rows = db
    .prepare("SELECT name, sealed FROM repository_secrets WHERE repository_id = ? ORDER BY name")
    .all(repositoryId)
    .map((row) => sealedRow.parse(row));

  if (rows.length && !key) {
    throw new SecretsNotConfiguredError();
  }

  return Object.fromEntries(rows.map((row) => [row.name, open(key!, row.sealed, context(repositoryId, row.name))]));
}

export class RepositorySecretStore {
  private readonly db: DatabaseSync;
  private readonly secretKey: Buffer | undefined;

  constructor(path: string, options: { secretKey?: Buffer } = {}) {
    this.db = openDatabase(path);
    this.secretKey = options.secretKey;
  }

  names(repositoryId: string): string[] {
    return this.db
      .prepare("SELECT name FROM repository_secrets WHERE repository_id = ? ORDER BY name")
      .all(repositoryId)
      .map((row) => z.object({ name: z.string() }).parse(row).name);
  }

  protections(repositoryId: string): Record<string, Protection> {
    const rows = this.db
      .prepare("SELECT name, hosts, in_body FROM repository_secrets WHERE repository_id = ? AND hosts IS NOT NULL")
      .all(repositoryId)
      .map((row) => z.object({ name: z.string(), hosts: z.string(), in_body: z.number() }).parse(row));

    return Object.fromEntries(rows.map((row) => [row.name, protectionFrom(row)!]));
  }

  /** `protection` left out keeps what the secret had; null gives the value to the agent. */
  set(repositoryId: string, name: string, value: string, protection?: Protection | null): string[] {
    const entry = { name: environmentName.parse(name), value: environmentValue.parse(value) };

    if (!this.secretKey) {
      throw new SecretsNotConfiguredError();
    }

    const names = this.names(repositoryId);

    if (!names.includes(entry.name) && names.length >= maxRepositorySecrets) {
      throw new SecretLimitError();
    }

    const kept = protection === undefined ? (this.protections(repositoryId)[entry.name] ?? null) : protection;

    if (kept && entry.value.length < minProtectedLength) {
      throw new ProtectionTooShortError();
    }

    this.db
      .prepare(`
      INSERT INTO repository_secrets (repository_id, name, sealed, updated_at, hosts, in_body) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (repository_id, name) DO UPDATE SET
        sealed = excluded.sealed, updated_at = excluded.updated_at, hosts = excluded.hosts, in_body = excluded.in_body
    `)
      .run(
        repositoryId,
        entry.name,
        seal(this.secretKey, entry.value, context(repositoryId, entry.name)),
        Date.now(),
        ...protectionColumns(kept),
      );

    return this.names(repositoryId);
  }

  remove(repositoryId: string, name: string): string[] {
    this.db.prepare("DELETE FROM repository_secrets WHERE repository_id = ? AND name = ?").run(repositoryId, name);

    return this.names(repositoryId);
  }

  close(): void {
    this.db.close();
  }
}
