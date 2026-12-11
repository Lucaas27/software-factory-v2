import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { type DeliveryMode, deliveryMode, selectableDeliveryMode } from "../delivery/policy.ts";
import { openDatabase } from "./database.ts";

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
    maxConcurrent: z.number().int().min(1).max(32),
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
    maxConcurrent: row.max_concurrent,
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
    const row = this.db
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

    if (!row) {
      throw new SettingsVersionConflictError();
    }

    return toSettings(row);
  }

  close(): void {
    this.db.close();
  }
}
