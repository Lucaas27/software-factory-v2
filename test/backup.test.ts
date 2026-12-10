import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { backupDatabase } from "../scripts/backup.mjs";
import { JobStore } from "../src/storage/jobs.ts";

test("online backup restores a consistent snapshot while the source remains open", async () => {
  const directory = mkdtempSync(join(tmpdir(), "factory-backup-"));
  const source = join(directory, "factory.sqlite");
  const destination = join(directory, "backup.sqlite");
  const jobs = new JobStore(source);

  try {
    const original = jobs.create({
      repositoryId: "repository",
      title: "Backed up",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    jobs.transition(original.id, original.version, "stopped");
    await backupDatabase(source, destination);
    jobs.transition(original.id, original.version + 1, "queued");

    const restored = new JobStore(destination);

    try {
      expect(restored.get(original.id)).toMatchObject({ state: "stopped", version: 2 });
      expect(restored.events(original.id).map((event) => event.sequence)).toEqual([1, 2]);
      expect(jobs.get(original.id)).toMatchObject({ state: "queued", version: 3 });
    } finally {
      restored.close();
    }

    if (process.platform !== "win32") {
      expect(statSync(destination).mode & 0o777).toBe(0o600);
    }
  } finally {
    jobs.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("backup refuses existing targets, missing sources and relative paths", async () => {
  const directory = mkdtempSync(join(tmpdir(), "factory-backup-invalid-"));
  const source = join(directory, "factory.sqlite");
  const destination = join(directory, "existing.sqlite");
  const jobs = new JobStore(source);
  writeFileSync(destination, "preserve");

  try {
    await expect(backupDatabase(source, destination)).rejects.toThrow();
    expect(readFileSync(destination, "utf8")).toBe("preserve");
    await expect(backupDatabase(join(directory, "missing.sqlite"), join(directory, "new.sqlite")))
      .rejects.toThrow();
    await expect(backupDatabase("relative.sqlite", destination)).rejects.toThrow(/absolute paths/);
  } finally {
    jobs.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
