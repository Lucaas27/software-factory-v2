import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 30,
  name: "archiving",
  up(db: DatabaseSync): void {
    // Finished jobs and goals a person has put away. They are only hidden from lists.
    for (const table of ["jobs", "goals"]) {
      if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'archived'`).get()) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))`);
      }
    }
  },
};
