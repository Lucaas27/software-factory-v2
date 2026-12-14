import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 53,
  name: "message-agent",
  up(db: DatabaseSync): void {
    const columns = db
      .prepare("PRAGMA table_info(goal_messages)")
      .all()
      .map((column) => column.name);

    if (!columns.includes("agent")) {
      db.exec("ALTER TABLE goal_messages ADD COLUMN agent TEXT");
    }
  },
};
