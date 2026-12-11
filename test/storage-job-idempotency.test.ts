import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { test, vi } from "vitest";
import { openDatabase } from "../src/storage/database.ts";
import { IdempotencyConflictError, JobStore } from "../src/storage/jobs.ts";
import { currentVersion } from "../src/storage/migrations/index.ts";

const input = {
  repositoryId: " repo ",
  title: " Job ",
  description: " body ",
  provider: "claude" as const,
  workerId: " worker ",
};

function directory(): string {
  return mkdtempSync(join(process.cwd(), ".job-idempotency-test-"));
}

test("replays the normalized creation snapshot across restart and rejects mismatches", () => {
  const dir = directory();
  const path = join(dir, "jobs.sqlite");
  const key = randomUUID();
  let store = new JobStore(path);

  try {
    const first = store.createIdempotent(input, key.toUpperCase());
    assert.equal(first.created, true);
    assert.equal(first.job.title, "Job");
    const updated = store.transition(first.job.id, 1, "claimed");
    store.close();
    store = new JobStore(path);
    assert.deepEqual(
      store.createIdempotent({ ...input, repositoryId: "repo", title: "Job", workerId: "worker" }, key),
      {
        job: first.job,
        created: false,
      },
    );
    assert.deepEqual(store.get(first.job.id), updated);
    for (const change of [
      { repositoryId: "another" },
      { title: "another" },
      { description: "body" },
      { provider: "codex" as const },
      { workerId: null },
    ]) {
      assert.throws(() => store.createIdempotent({ ...input, ...change }, key), IdempotencyConflictError);
    }
    assert.throws(() => store.createIdempotent(input, ` ${key}`));
    assert.throws(() => store.createIdempotent(input, "not-a-uuid"));
    assert.throws(() => store.createIdempotent({ ...input, externalIssue: {} } as typeof input, randomUUID()));
    assert.equal(store.list().jobs.length, 1);
    assert.equal(store.events(first.job.id).length, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key expires exactly 24 hours after creation, without replay extending it", () => {
  const dir = directory();
  const store = new JobStore(join(dir, "jobs.sqlite"));
  const key = randomUUID();
  vi.useFakeTimers();

  try {
    vi.setSystemTime(new Date("2025-01-01T00:00:00.000Z"));
    const first = store.createIdempotent(input, key);
    vi.advanceTimersByTime(24 * 60 * 60 * 1000 - 1);
    assert.equal(store.createIdempotent(input, key).created, false);
    assert.throws(() => store.createIdempotent({ ...input, title: "Other" }, key), IdempotencyConflictError);
    vi.advanceTimersByTime(1);
    const second = store.createIdempotent({ ...input, title: "Other" }, key);
    assert.equal(second.created, true);
    assert.notEqual(second.job.id, first.job.id);
    assert.equal(store.list().jobs.length, 2);
    assert.equal(store.events(second.job.id).length, 1);
  } finally {
    vi.useRealTimers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("event and request record failures roll back the entire creation", () => {
  const dir = directory();
  const path = join(dir, "jobs.sqlite");
  const store = new JobStore(path);
  const db = new DatabaseSync(path);
  const key = randomUUID();

  try {
    for (const table of ["job_events", "manual_job_requests"]) {
      db.exec(`CREATE TRIGGER reject_insert BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'rejected'); END`);
      assert.throws(() => store.createIdempotent(input, key), /rejected/);
      assert.equal(store.list().jobs.length, 0);
      assert.equal(db.prepare("SELECT count(*) AS count FROM job_events").get()?.count, 0);
      assert.equal(db.prepare("SELECT count(*) AS count FROM manual_job_requests").get()?.count, 0);
      db.exec("DROP TRIGGER reject_insert");
    }
    assert.equal(store.createIdempotent(input, key).created, true);
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v6 migration preserves jobs and events and installs durable request bindings", () => {
  const dir = directory();
  const path = join(dir, "jobs.sqlite");
  let store = new JobStore(path);

  try {
    const original = store.create(input).job;
    store.close();
    const old = new DatabaseSync(path);
    old.exec("DROP TABLE execution_settings; DROP TABLE manual_job_requests; PRAGMA user_version = 6");
    old.close();

    const migrated = openDatabase(path);
    assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, currentVersion);
    assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
    migrated.close();
    store = new JobStore(path);
    assert.deepEqual(store.get(original.id), original);
    assert.equal(store.events(original.id).length, 1);
    const key = randomUUID();
    const created = store.createIdempotent(input, key);
    assert.equal(created.created, true);
    assert.deepEqual(store.createIdempotent(input, key), { job: created.job, created: false });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a conflicting v6 migration leaves the version and existing data intact", () => {
  const dir = directory();
  const path = join(dir, "jobs.sqlite");
  const store = new JobStore(path);
  const original = store.create(input).job;
  store.close();

  try {
    const old = new DatabaseSync(path);
    old.exec(`
      DROP TABLE manual_job_requests;
      CREATE TABLE manual_job_requests (marker TEXT NOT NULL);
      INSERT INTO manual_job_requests VALUES ('untouched');
      PRAGMA user_version = 6;
    `);
    old.close();
    assert.throws(() => openDatabase(path), /already exists/);
    const check = new DatabaseSync(path);
    try {
      assert.equal(check.prepare("PRAGMA user_version").get()?.user_version, 6);
      assert.equal(check.prepare("SELECT marker FROM manual_job_requests").get()?.marker, "untouched");
      assert.equal(check.prepare("SELECT id FROM jobs").get()?.id, original.id);
      assert.equal(check.prepare("SELECT count(*) AS count FROM job_events").get()?.count, 1);
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent connections create only one job for a request", async () => {
  const dir = directory();
  const path = join(dir, "jobs.sqlite");
  const initial = new JobStore(path);
  initial.close();
  const moduleUrl = pathToFileURL(join(process.cwd(), "src", "storage", "jobs.ts")).href;
  const key = randomUUID();
  const workers: Worker[] = [];

  try {
    const script = `
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData.moduleUrl).then(({ JobStore }) => {
        const store = new JobStore(workerData.path);
        parentPort.postMessage({ ready: true });
        parentPort.once("message", () => {
          try { parentPort.postMessage({ result: store.createIdempotent(workerData.input, workerData.key) }); }
          catch (error) { parentPort.postMessage({ error: String(error) }); }
          finally { store.close(); }
        });
      }).catch((error) => { throw error; });
    `;
    const results = Array.from({ length: 4 }, () => {
      const worker = new Worker(script, { eval: true, workerData: { moduleUrl, path, input, key } });
      workers.push(worker);
      return {
        ready: new Promise<void>((resolve, reject) => {
          worker.once("error", reject);
          worker.once("message", () => resolve());
        }),
        result: new Promise<{ job: { id: string }; created: boolean }>((resolve, reject) => {
          worker.once("error", reject);
          worker.on("message", (message) => {
            if (message.error) reject(new Error(message.error));
            if (message.result) resolve(message.result);
          });
        }),
      };
    });
    await Promise.all(results.map(({ ready }) => ready));
    workers.forEach((worker) => worker.postMessage("start"));
    const outcomes = await Promise.all(results.map(({ result }) => result));
    assert.equal(outcomes.filter(({ created }) => created).length, 1);
    assert.equal(new Set(outcomes.map(({ job }) => job.id)).size, 1);
    const check = new JobStore(path);
    try {
      assert.equal(check.list().jobs.length, 1);
      assert.equal(check.events(outcomes[0].job.id).length, 1);
    } finally {
      check.close();
    }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    rmSync(dir, { recursive: true, force: true });
  }
});
