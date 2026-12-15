import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 56,
  name: "notification-outbox",
  up(db: DatabaseSync): void {
    // One row for each job change a person may want to hear about. The event id is the job and the sequence of the
    // change, so the same change can never be listed twice, and a later genuine change gets a new id.
    db.exec(`
      CREATE TABLE IF NOT EXISTS notification_outbox (
        event_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        status TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'abandoned', 'expired')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS notification_outbox_pending ON notification_outbox (state, next_attempt_at);
    `);

    // The job number is read from the job when sending, so this does not depend on the jobs table's columns.
    // Written in the same transaction as the change itself, wherever in the code it is made. Nothing is sent here.
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS notify_job_change
      AFTER INSERT ON job_events
      WHEN NEW.type = 'state_changed' AND json_extract(NEW.data, '$.to') IN ('ready', 'waiting', 'done', 'failed')
      BEGIN
        INSERT OR IGNORE INTO notification_outbox (event_id, job_id, status, occurred_at)
        VALUES (
          NEW.job_id || '.' || NEW.sequence,
          NEW.job_id,
          json_extract(NEW.data, '$.to'),
          NEW.created_at
        );
      END;
    `);
  },
};
