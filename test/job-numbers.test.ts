import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { JobStore } from "../src/storage/jobs.ts";

const base = {
  repositoryId: "github:owner/repo",
  title: "Job",
  description: "",
  provider: "claude" as const,
  workerId: null,
};

function withDatabase(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "factory-job-numbers-"));

  try {
    run(join(dir, "factory.sqlite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("each new job gets the next number", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);

    try {
      const first = jobs.create({ ...base }).job;
      const second = jobs.create({ ...base }).job;

      expect([first.number, second.number]).toEqual([1, 2]);
      expect(jobs.get(second.id)?.number).toBe(2);
    } finally {
      jobs.close();
    }
  }));

test("jobs made before numbers existed are numbered oldest first", () =>
  withDatabase((path) => {
    const before = new JobStore(path);
    const older = before.create({ ...base, title: "Older" }).job;
    const newer = before.create({ ...base, title: "Newer" }).job;
    before.close();

    // Back to the previous schema: no numbers, and the first row is the newest job.
    const db = new DatabaseSync(path);
    db.exec("DROP TRIGGER jobs_number; DROP INDEX jobs_number_unique; ALTER TABLE jobs DROP COLUMN number");
    db.prepare("UPDATE jobs SET created_at = ? WHERE id = ?").run("2030-01-01T00:00:00.000Z", older.id);
    db.exec("PRAGMA user_version = 34");
    db.close();

    const jobs = new JobStore(path);

    try {
      expect(jobs.get(newer.id)?.number).toBe(1);
      expect(jobs.get(older.id)?.number).toBe(2);
      expect(jobs.create({ ...base }).job.number).toBe(3);
    } finally {
      jobs.close();
    }
  }));
