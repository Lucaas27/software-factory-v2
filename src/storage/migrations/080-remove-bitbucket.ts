import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

const bitbucket = "(SELECT id FROM repositories WHERE provider = 'bitbucket')";
const unfinished = `repository_id IN ${bitbucket} AND state NOT IN ('done', 'failed', 'stopped', 'interrupted')`;

export const migration: Migration = {
  version: 80,
  name: "remove-bitbucket",
  up(db: DatabaseSync): void {
    // Bitbucket is no longer supported. Its token would fail to be read, and its repositories leave the factory as
    // if a person had removed them. Nothing is deleted but secrets. Old rows keep their provider, which the tables'
    // CHECKs still allow.
    db.exec(`
      DELETE FROM stored_tokens WHERE name = 'bitbucket_publish';
      DELETE FROM repository_secrets WHERE repository_id IN ${bitbucket};
      UPDATE repositories SET removed = 1, lead_enabled = 0 WHERE provider = 'bitbucket';
      UPDATE job_attempts SET state = 'interrupted'
        WHERE state IN ('claimed', 'working', 'waiting', 'verifying')
          AND job_id IN (SELECT id FROM jobs WHERE ${unfinished});
      INSERT INTO job_events (job_id, sequence, type, data, created_at)
        SELECT id, version + 1, 'state_changed', json_object('from', state, 'to', 'stopped'),
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        FROM jobs WHERE ${unfinished};
      UPDATE jobs SET state = 'stopped', version = version + 1 WHERE ${unfinished};
      UPDATE jobs SET archived = 1 WHERE repository_id IN ${bitbucket};
      UPDATE goals SET archived = 1, state = CASE WHEN state = 'draft' THEN 'cancelled' ELSE state END
        WHERE repository_id IN ${bitbucket};
    `);
  },
};
