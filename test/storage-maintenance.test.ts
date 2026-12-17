import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { openDatabase } from "../src/storage/database.ts";
import { detailRetentionMs, StorageMaintenance } from "../src/storage/maintenance.ts";

const day = 24 * 60 * 60 * 1_000;
let dir = "";
let path = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-maintenance-"));
  path = join(dir, "factory.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A job in `state` whose last event happened `ageDays` ago, with one row of each kind of bulky detail. */
function seed(state: string, archived: boolean, ageDays: number, now: number): string {
  const db = openDatabase(path);
  const id = randomUUID();
  const at = new Date(now - ageDays * day).toISOString();

  db.prepare(
    "INSERT INTO jobs (id, repository_id, title, description, provider, state, version, created_at, archived) " +
      "VALUES (?, 'repo', 't', '', 'claude', ?, 1, ?, ?)",
  ).run(id, state, at, archived ? 1 : 0);
  db.prepare("INSERT INTO job_events (job_id, sequence, type, data, created_at) VALUES (?, 1, 'created', '{}', ?)").run(
    id,
    at,
  );
  db.prepare("INSERT INTO job_notes (job_id, generation, source, text, created_at) VALUES (?, 1, 'agent', 'x', 1)").run(
    id,
  );
  db.prepare(
    "INSERT INTO job_review_notes (job_id, generation, kind, text, created_at) VALUES (?, 1, 'unsure', 'x', 1)",
  ).run(id);
  db.prepare("INSERT INTO job_questions (job_id, generation, question, asked_at) VALUES (?, 1, 'q', 1)").run(id);
  db.close();
  return id;
}

function counts(id: string): { jobs: number; events: number; notes: number; review: number; questions: number } {
  const db = openDatabase(path);
  const one = (table: string) =>
    Number(
      (
        db.prepare(`SELECT count(*) c FROM ${table} WHERE ${table === "jobs" ? "id" : "job_id"} = ?`).get(id) as {
          c: number;
        }
      ).c,
    );
  const result = {
    jobs: one("jobs"),
    events: one("job_events"),
    notes: one("job_notes"),
    review: one("job_review_notes"),
    questions: one("job_questions"),
  };
  db.close();
  return result;
}

test("old archived jobs lose their progress notes, review notes and questions but keep the job and its history", () => {
  const now = Date.now();
  const old = seed("done", true, 91, now);
  const maintenance = new StorageMaintenance(path);

  expect(maintenance.pruneFinishedJobs(now)).toBe(1);
  expect(counts(old)).toEqual({ jobs: 1, events: 1, notes: 0, review: 0, questions: 0 });
  expect(maintenance.pruneFinishedJobs(now)).toBe(0);
  maintenance.close();
});

test("recent, unarchived and unfinished jobs are left alone", () => {
  const now = Date.now();
  const recent = seed("done", true, 89, now);
  const visible = seed("done", false, 400, now);
  const running = seed("working", false, 400, now);
  const archivedReview = seed("ready", true, 400, now);
  const maintenance = new StorageMaintenance(path);

  expect(maintenance.pruneFinishedJobs(now)).toBe(0);

  for (const id of [recent, visible, running, archivedReview]) {
    expect(counts(id)).toEqual({ jobs: 1, events: 1, notes: 1, review: 1, questions: 1 });
  }

  expect(detailRetentionMs).toBe(90 * day);
  maintenance.close();
});

test("the file is only compacted when a good part of it is free space", () => {
  const db = openDatabase(path);
  db.exec("CREATE TABLE filler (v TEXT)");
  const insert = db.prepare("INSERT INTO filler VALUES (?)");

  // Far more than the empty schema, which grows with every migration.
  for (let index = 0; index < 800; index++) {
    insert.run("x".repeat(4_000));
  }

  db.close();
  const maintenance = new StorageMaintenance(path);
  const full = statSync(path).size;

  expect(maintenance.compactIfWasteful({ minimumFreeBytes: 1 })).toBe(false);
  expect(statSync(path).size).toBe(full);

  const cleared = openDatabase(path);
  cleared.exec("DELETE FROM filler");
  cleared.close();

  expect(maintenance.size().freeBytes).toBeGreaterThan(full / 2);
  expect(maintenance.compactIfWasteful({ minimumFreeBytes: 1_000_000_000 })).toBe(false);
  expect(maintenance.compactIfWasteful({ minimumFreeBytes: 1 })).toBe(true);
  expect(statSync(path).size).toBeLessThan(full / 4);
  expect(maintenance.size()).toMatchObject({ freeBytes: 0, bytes: statSync(path).size });
  maintenance.close();
});

test("the dashboard can read how big the database is", async () => {
  const { createAdminApi } = await import("../src/server/admin/api.ts");
  const { JobStore } = await import("../src/storage/jobs.ts");
  const { RepositoryStore } = await import("../src/storage/repositories.ts");
  const { SettingsStore } = await import("../src/storage/settings.ts");
  const { WorkerCredentialStore } = await import("../src/workers/credentials.ts");
  const jobs = new JobStore(path);
  const maintenance = new StorageMaintenance(path);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    workers: new WorkerCredentialStore(path),
    repositories: new RepositoryStore(path),
    settings: new SettingsStore(path),
    storageSize: () => maintenance.size(),
    isIdempotencyConflict: () => false,
  });

  maintenance.checkpoint();
  const response = await admin("getStorage", new Request("https://f.example/api/v1/storage"));
  const body = (await response.json()) as { bytes: number; freeBytes: number };

  expect(response.status).toBe(200);
  expect(body.bytes).toBe(statSync(path).size);
  expect(body.freeBytes).toBeGreaterThanOrEqual(0);
  maintenance.close();
  jobs.close();
});

test("the database runs in write-ahead mode, so readers and a writer do not block each other", () => {
  const writer = openDatabase(path);
  const reader = openDatabase(path);

  expect(writer.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  writer.exec("CREATE TABLE seen (v INTEGER)");
  writer.exec("BEGIN IMMEDIATE");
  writer.exec("INSERT INTO seen VALUES (1)");
  // A rollback-journal database would make this read wait for the open write until it timed out.
  expect(reader.prepare("SELECT count(*) c FROM seen").get()).toEqual({ c: 0 });
  writer.exec("COMMIT");
  expect(reader.prepare("SELECT count(*) c FROM seen").get()).toEqual({ c: 1 });
  writer.close();
  reader.close();
});

test("compacting also empties the write-ahead log file", () => {
  const maintenance = new StorageMaintenance(path);
  const db = openDatabase(path);
  db.exec("CREATE TABLE filler (v TEXT)");
  const insert = db.prepare("INSERT INTO filler VALUES (?)");

  for (let index = 0; index < 100; index++) {
    insert.run("x".repeat(4_000));
  }

  expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
  maintenance.checkpoint();
  expect(statSync(`${path}-wal`).size).toBe(0);
  db.close();
  maintenance.close();
});
