import type { DatabaseSync } from "node:sqlite";

/** One step of the schema. `up` must be safe to run on a database that already has some of it. */
export type Migration = {
  /** Consecutive from 1. The database remembers the highest one it has run in `PRAGMA user_version`. */
  version: number;
  name: string;
  up(db: DatabaseSync): void;
};
