import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { currentVersion, migrations } from "./migrations/index.ts";

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  let inTransaction = false;

  try {
    // Write-ahead mode lets reads go on while a write is under way. It is kept in the file, so it is set once and then
    // stays; NORMAL syncing is the safe pairing for it (a crash can lose the last commit, never corrupt the file).
    db.exec(
      "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
    );
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;

    const { user_version: version } = z
      .object({ user_version: z.number().int().min(0) })
      .parse(db.prepare("PRAGMA user_version").get());

    if (version > currentVersion) {
      throw new Error(`Unsupported database version: ${version}`);
    }
    for (const migration of migrations) {
      if (version < migration.version) {
        migration.up(db);
      }
    }

    db.exec(`PRAGMA user_version = ${currentVersion}`);
    db.exec("COMMIT");
    inTransaction = false;

    return db;
  } catch (error) {
    try {
      if (inTransaction) {
        db.exec("ROLLBACK");
      }
    } finally {
      db.close();
    }

    throw error;
  }
}

/** Runs the operation in one transaction, or as part of the one already open on this connection. */
export function inTransaction<T>(db: DatabaseSync, operation: () => T): T {
  if (db.isTransaction) {
    return operation();
  }

  db.exec("BEGIN IMMEDIATE");

  try {
    const result = operation();
    db.exec("COMMIT");

    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
