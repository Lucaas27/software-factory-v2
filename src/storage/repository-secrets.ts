import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { open, seal } from "../secrets/crypto.ts";
import { environmentName, environmentValue, maxRepositorySecrets } from "../secrets/env.ts";
import { openDatabase } from "./database.ts";
import { SecretsNotConfiguredError } from "./jobs.ts";

export class SecretLimitError extends Error {
  constructor() {
    super(`A repository holds at most ${maxRepositorySecrets} secrets`);
    this.name = "SecretLimitError";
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

  set(repositoryId: string, name: string, value: string): string[] {
    const entry = { name: environmentName.parse(name), value: environmentValue.parse(value) };

    if (!this.secretKey) {
      throw new SecretsNotConfiguredError();
    }

    const names = this.names(repositoryId);

    if (!names.includes(entry.name) && names.length >= maxRepositorySecrets) {
      throw new SecretLimitError();
    }

    this.db
      .prepare(`
      INSERT INTO repository_secrets (repository_id, name, sealed, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (repository_id, name) DO UPDATE SET sealed = excluded.sealed, updated_at = excluded.updated_at
    `)
      .run(repositoryId, entry.name, seal(this.secretKey, entry.value, context(repositoryId, entry.name)), Date.now());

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
