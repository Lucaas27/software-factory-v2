import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import { openDatabase } from "../src/storage/database.ts";
import { currentVersion, migrations } from "../src/storage/migrations/index.ts";

test("migrations are numbered consecutively from 1 with unique names", () => {
  expect(migrations.map((migration) => migration.version)).toEqual(migrations.map((_, index) => index + 1));
  expect(new Set(migrations.map((migration) => migration.name)).size).toBe(migrations.length);
});

test("a new database ends at the current version, and reopening it changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));

  try {
    const path = join(dir, "factory.sqlite");
    for (let round = 0; round < 2; round += 1) {
      const db = openDatabase(path);
      try {
        expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: currentVersion });
      } finally {
        db.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
