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
        setup_started_at TEXT
      );

      CREATE TABLE IF NOT EXISTS app_production_releases (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL REFERENCES repositories(id),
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
        UNIQUE (repository_id, goal_id)
      );

      CREATE INDEX IF NOT EXISTS app_production_releases_open
        ON app_production_releases (state, restore_state);
    `);
  },
};
