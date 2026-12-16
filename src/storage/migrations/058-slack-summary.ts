import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 58,
  name: "slack-summary",
  up(db: DatabaseSync): void {
    // A line a person typed on purpose to be shown in Slack alerts. Empty for every job made before this, and for any
    // job where none was typed. It is never filled in from anything else, and nothing else reads it.
    const columns = db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[];

    if (!columns.some((column) => column.name === "slack_summary")) {
      db.exec("ALTER TABLE jobs ADD COLUMN slack_summary TEXT");
    }
  },
};
