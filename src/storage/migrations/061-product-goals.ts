import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 61,
  name: "product-goals",
  up(db: DatabaseSync): void {
    const columns = db.prepare("SELECT name FROM pragma_table_info('goals')").all() as { name: string }[];

    if (!columns.some((column) => column.name === "product")) {
      db.exec("ALTER TABLE goals ADD COLUMN product INTEGER NOT NULL DEFAULT 0");
    }
  },
};
