import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 46,
  name: "question-secrets",
  up(db: DatabaseSync): void {
    // The variable names a question asks for, as JSON. Null when it is a plain question.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('job_questions') WHERE name = 'secrets'").get()) {
      db.exec("ALTER TABLE job_questions ADD COLUMN secrets TEXT");
    }
  },
};
