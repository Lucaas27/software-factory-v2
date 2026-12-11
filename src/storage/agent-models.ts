import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { type AgentModel, type ModelDefault, modelDefaultInput } from "../agents/model-names.ts";
import { openDatabase } from "./database.ts";

type ModelDefaultProvider = z.input<typeof modelDefaultInput>["provider"];

/** The models each agent last reported. The local worker writes them; the dashboard reads them. */
export class AgentModelStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  set(provider: ModelDefaultProvider, models: AgentModel[], now = Date.now()): void {
    this.db
      .prepare(`
      INSERT INTO agent_models (provider, models, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (provider) DO UPDATE SET models = excluded.models, updated_at = excluded.updated_at
    `)
      .run(provider, JSON.stringify(models), now);
  }

  list(): Record<string, AgentModel[]> {
    return Object.fromEntries(
      this.db
        .prepare("SELECT provider, models FROM agent_models")
        .all()
        .map((value) => {
          const row = z.object({ provider: z.string(), models: z.string() }).parse(value);

          return [row.provider, JSON.parse(row.models) as AgentModel[]];
        }),
    );
  }

  /** What jobs of each provider use when they name nothing. Both empty removes the entry. */
  setDefault(input: z.input<typeof modelDefaultInput>): void {
    const { provider, model, effort } = modelDefaultInput.parse(input);

    if (model === null && effort === null) {
      this.db.prepare("DELETE FROM model_defaults WHERE provider = ?").run(provider);
      return;
    }

    this.db
      .prepare(`
      INSERT INTO model_defaults (provider, model, effort) VALUES (?, ?, ?)
      ON CONFLICT (provider) DO UPDATE SET model = excluded.model, effort = excluded.effort
    `)
      .run(provider, model, effort);
  }

  defaults(): Record<string, ModelDefault> {
    return Object.fromEntries(
      this.db
        .prepare("SELECT provider, model, effort FROM model_defaults")
        .all()
        .map((value) => {
          const row = z
            .object({ provider: z.string(), model: z.string().nullable(), effort: z.string().nullable() })
            .parse(value);

          return [row.provider, { model: row.model, effort: row.effort }];
        }),
    );
  }

  close(): void {
    this.db.close();
  }
}
