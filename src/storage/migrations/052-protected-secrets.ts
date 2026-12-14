import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 52,
  name: "protected-secrets",
  up(db: DatabaseSync): void {
    // Where a secret kept by the factory may be sent. With no hosts it is given to the agent, as before.
    for (const table of ["repository_secrets", "job_environment"]) {
      const columns = db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((column) => column.name);

      if (!columns.includes("hosts")) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN hosts TEXT`);
        db.exec(`ALTER TABLE ${table} ADD COLUMN in_body INTEGER NOT NULL DEFAULT 0`);
      }
    }
  },
};
