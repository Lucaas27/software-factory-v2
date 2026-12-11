import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 24,
  name: "goals",
  up(db: DatabaseSync): void {
    // Goals: a person's aim for a repository, planned into jobs by a planner job and approved by the person.
    db.exec(`
      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        provider TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('draft', 'approved', 'cancelled')),
        planner_job_id TEXT REFERENCES jobs(id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS goals_repository ON goals (repository_id, created_at);
      CREATE INDEX IF NOT EXISTS goals_planner ON goals (planner_job_id);
      CREATE TABLE IF NOT EXISTS goal_plans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL REFERENCES goals(id),
        job_id TEXT NOT NULL REFERENCES jobs(id),
        generation INTEGER NOT NULL,
        plan TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS goal_plans_goal ON goal_plans (goal_id, id);
    `);
    const jobColumns = db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[];

    if (!jobColumns.some((column) => column.name === "goal_id")) {
      // The goal a job was planned for, set when a plan is approved.
      db.exec("ALTER TABLE jobs ADD COLUMN goal_id TEXT");
    }
  },
};
