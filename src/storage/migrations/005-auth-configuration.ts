import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 5,
  name: "auth-configuration",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE auth_configuration (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        fingerprint TEXT NOT NULL
      );
    `);
  },
};
