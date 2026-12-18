import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 68,
  name: "app-production",
  up(db: DatabaseSync): void {
    const has = (column: string) =>
      db.prepare("SELECT 1 FROM pragma_table_info('repositories') WHERE name = ?").get(column) !== undefined;

    // What staging last showed, kept for the production proposal.
    for (const column of ["last_ok_sha", "last_ok_at", "last_failed_at"]) {
      if (!has(column)) {
        db.exec(`ALTER TABLE repositories ADD COLUMN ${column} TEXT`);
      }
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS app_production (
        repository_id TEXT PRIMARY KEY REFERENCES repositories(id),
        setup_state TEXT NOT NULL DEFAULT 'none' CHECK (setup_state IN ('none', 'starting', 'done', 'failed')),
        setup_sha TEXT,
        setup_started_at TEXT,
        -- The newest comment on setup_sha when setup was tapped. Older markers belong to an earlier try.
        setup_after INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS app_production_releases (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL REFERENCES repositories(id),
        -- The goal whose finishing triggered the proposal; the commit is the identity.
        goal_id TEXT NOT NULL,
        sha TEXT NOT NULL,
        version TEXT NOT NULL,
        notes TEXT NOT NULL,
        database_change TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'proposed'
          CHECK (state IN ('proposed', 'declined', 'superseded', 'releasing', 'released', 'rolled_back', 'failed')),
        proposed_at TEXT NOT NULL,
        tapped_at TEXT,
        finished_at TEXT,
        kind TEXT CHECK (kind IN ('update', 'build', 'none')),
        deployed INTEGER CHECK (deployed IN (0, 1)),
        bookmark TEXT,
        bookmark_at TEXT,
        reason TEXT,
        restore_state TEXT NOT NULL DEFAULT 'none'
          CHECK (restore_state IN ('none', 'offered', 'restoring', 'restored', 'failed')),
        restore_started_at TEXT,
        -- The newest comment on the commit when the restore was tapped; the same idea as setup_after.
        restore_after INTEGER NOT NULL DEFAULT 0,
        UNIQUE (repository_id, sha)
      );

      -- When each repository's goals were first seen done. A row with baseline 1 was done before the repository was
      -- first looked at (or is that first look itself) and never triggers a proposal.
      CREATE TABLE IF NOT EXISTS app_goals_done (
        goal_id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        baseline INTEGER NOT NULL CHECK (baseline IN (0, 1))
      );

      CREATE INDEX IF NOT EXISTS app_goals_done_repository ON app_goals_done (repository_id, seen_at);

      CREATE INDEX IF NOT EXISTS app_production_releases_open
        ON app_production_releases (state, restore_state);
    `);
  },
};
