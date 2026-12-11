import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 28,
  name: "agent-models",
  up(db: DatabaseSync): void {
    // The model and effort a job or goal asked for (null: the agent's default), and the models agents report.
    for (const table of ["jobs", "goals"]) {
      const columns = db
        .prepare(`SELECT name FROM pragma_table_info('${table}')`)
        .all()
        .map((row) => z.object({ name: z.string() }).parse(row).name);

      for (const column of ["model", "effort"]) {
        if (!columns.includes(column)) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
        }
      }
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_models (
        provider TEXT PRIMARY KEY,
        models TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  },
};
