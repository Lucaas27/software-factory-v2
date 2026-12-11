import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 37,
  name: "goal-issues",
  up(db: DatabaseSync): void {
    // The GitHub issues a goal plans, and the issues each job covers. A job that closes an issue says so in its
    // pull request; jobs imported earlier each close theirs.
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_issues (
        goal_id TEXT NOT NULL REFERENCES goals(id),
        number INTEGER NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (goal_id, number)
      );
      CREATE TABLE IF NOT EXISTS job_issues (
        job_id TEXT NOT NULL REFERENCES jobs(id),
        number INTEGER NOT NULL,
        closes INTEGER NOT NULL CHECK (closes IN (0, 1)),
        PRIMARY KEY (job_id, number)
      );
      INSERT OR IGNORE INTO job_issues (job_id, number, closes)
      SELECT job_id, CAST(external_id AS INTEGER), 1 FROM external_issues
      WHERE provider = 'github' AND CAST(external_id AS INTEGER) > 0;
    `);
  },
};
