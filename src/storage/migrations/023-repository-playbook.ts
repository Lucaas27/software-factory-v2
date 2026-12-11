import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 23,
  name: "repository-playbook",
  up(db: DatabaseSync): void {
    // Instructions written for a repository on the Playbooks page, added to every job's playbook there.
    const columns = db.prepare("PRAGMA table_info(repositories)").all() as { name: string }[];

    if (!columns.some((column) => column.name === "playbook")) {
      db.exec("ALTER TABLE repositories ADD COLUMN playbook TEXT NOT NULL DEFAULT ''");
    }
  },
};
