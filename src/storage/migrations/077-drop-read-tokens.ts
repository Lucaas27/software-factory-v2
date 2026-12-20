import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 77,
  name: "drop-read-tokens",
  up(db: DatabaseSync): void {
    // The factory now watches production with the shared Cloudflare and Expo tokens. The two read-only tokens are no
    // longer a thing, so a stored one would only fail to be read. Its table keeps the old names in its CHECK; they do
    // no harm there.
    db.exec("DELETE FROM stored_tokens WHERE name IN ('cloudflare_read', 'expo_read')");
  },
};
