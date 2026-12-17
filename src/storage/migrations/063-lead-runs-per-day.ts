import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migration.ts";

export const migration: Migration = {
  version: 63,
  name: "lead-runs-per-day",
  up(db: DatabaseSync): void {
    // The default doubled. A number the owner chose themselves is left as it is.
    db.exec("UPDATE lead_settings SET runs_per_day = 120 WHERE runs_per_day = 60");
  },
};
