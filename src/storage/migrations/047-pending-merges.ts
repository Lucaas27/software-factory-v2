import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 47,
  name: "pending-merges",
  up(db: DatabaseSync): void {
    // Until when the server tries to merge a pull request once its checks pass. Null when it is not merging it.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('job_deliveries') WHERE name = 'merge_until'").get()) {
      db.exec("ALTER TABLE job_deliveries ADD COLUMN merge_until INTEGER");
    }

    // Sending a job back, stopping or archiving it cancels the merge, however it was done.
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS cancel_pending_merge
      AFTER UPDATE OF state, archived ON jobs
      WHEN NEW.state NOT IN ('ready', 'done') OR NEW.archived = 1
      BEGIN
        UPDATE job_deliveries SET merge_until = NULL WHERE job_id = NEW.id AND merge_until IS NOT NULL;
      END;
    `);
  },
};
