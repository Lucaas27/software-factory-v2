import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { maxConcurrentJobs } from "../agents/slots.ts";
import { type DeliveryMode, deliveryMode, selectableDeliveryMode } from "../delivery/policy.ts";
import { inTransaction, openDatabase } from "./database.ts";

const providers = z
  .array(z.enum(["claude", "codex", "copilot"]))
  .max(3)
  .refine((values) => new Set(values).size === values.length);
const version = z
  .number()
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER - 1);
export const settingsUpdateInput = z
  .object({
    version,
    maxConcurrent: z.number().int().min(1).max(maxConcurrentJobs),
    enabledProviders: providers,
    // Omitted means "keep the current mode".
    deliveryMode: selectableDeliveryMode.optional(),
    maxAttempts: z.number().int().min(1).max(20).optional(),
  })
  .strict();
const settingsRow = z.object({
  version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  max_concurrent: z.number().int().min(1).max(32),
  enabled_providers: z.string(),
  delivery_mode: deliveryMode,
  max_attempts: z.number().int().min(1).max(20),
});

/** Author and committer for commits the agents make: one name and one address. */
export const gitIdentityInput = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^\0\r\n<>]+$/),
    email: z
      .string()
      .trim()
      .min(3)
      .max(200)
      .regex(/^[^\s\0<>]+@[^\s\0<>]+$/),
  })
  .strict();
export type GitIdentity = z.infer<typeof gitIdentityInput>;

export type SettingsUpdate = z.input<typeof settingsUpdateInput>;
export type ExecutionSettings = {
  version: number;
  maxConcurrent: number;
  enabledProviders: SettingsUpdate["enabledProviders"];
  deliveryMode: DeliveryMode;
  // Attempts a job may use before a retry needs an explicit "retry anyway".
  maxAttempts: number;
};

export class SettingsVersionConflictError extends Error {
  constructor() {
    super("Execution settings version conflict");
    this.name = "SettingsVersionConflictError";
  }
}

function toSettings(value: unknown): ExecutionSettings {
  const row = settingsRow.parse(value);

  return {
    version: row.version,
    // 32 could be chosen before the lead agent had the last place.
    maxConcurrent: Math.min(row.max_concurrent, maxConcurrentJobs),
    enabledProviders: providers.parse(JSON.parse(row.enabled_providers)),
    deliveryMode: row.delivery_mode,
    maxAttempts: row.max_attempts,
  };
}

/** Reads on the caller's connection so claims use the same transaction. */
export function readSettings(db: DatabaseSync): ExecutionSettings {
  return toSettings(
    db
      .prepare(`
    SELECT version, max_concurrent, enabled_providers, delivery_mode, max_attempts
    FROM execution_settings WHERE id = 1
  `)
      .get(),
  );
}

/**
 * The lead agent merges by itself, so it goes off wherever finished work no longer may. It stays off until switched on
 * again. Call it after changing how work is delivered, in the same transaction.
 */
export function switchOffLeads(db: DatabaseSync): void {
  db.prepare(`
    UPDATE repositories SET lead_enabled = 0 WHERE lead_enabled = 1
      AND COALESCE(delivery_mode, (SELECT delivery_mode FROM execution_settings WHERE id = 1)) <> 'auto_merge'
  `).run();
}

export class SettingsStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  get(): ExecutionSettings {
    return readSettings(this.db);
  }

  update(input: SettingsUpdate): ExecutionSettings {
    const data = settingsUpdateInput.parse(input);
    const row = inTransaction(this.db, () => {
      const updated = this.db
        .prepare(`
      UPDATE execution_settings
      SET version = version + 1, max_concurrent = ?, enabled_providers = ?,
          delivery_mode = COALESCE(?, delivery_mode), max_attempts = COALESCE(?, max_attempts)
      WHERE id = 1 AND version = ?
      RETURNING version, max_concurrent, enabled_providers, delivery_mode, max_attempts
    `)
        .get(
          data.maxConcurrent,
          JSON.stringify(data.enabledProviders),
          data.deliveryMode ?? null,
          data.maxAttempts ?? null,
          data.version,
        );
      switchOffLeads(this.db);

      return updated;
    });

    if (!row) {
      throw new SettingsVersionConflictError();
    }

    return toSettings(row);
  }

  /** The identity set in Settings, or null to use the worker's default. */
  gitIdentity(): GitIdentity | null {
    const row = this.db.prepare("SELECT name, email FROM git_identity WHERE id = 1").get();

    return row ? gitIdentityInput.parse(row) : null;
  }

  setGitIdentity(input: GitIdentity | null, now = Date.now()): GitIdentity | null {
    if (input === null) {
      this.db.prepare("DELETE FROM git_identity WHERE id = 1").run();

      return null;
    }

    const value = gitIdentityInput.parse(input);
    this.db
      .prepare(`
      INSERT INTO git_identity (id, name, email, updated_at) VALUES (1, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, updated_at = excluded.updated_at
    `)
      .run(value.name, value.email, now);

    return value;
  }

  close(): void {
    this.db.close();
  }
}
