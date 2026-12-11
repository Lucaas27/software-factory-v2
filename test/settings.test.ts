import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { expect, test } from "vitest";
import { openDatabase } from "../src/storage/database.ts";
import { currentVersion } from "../src/storage/migrations/index.ts";
import { SettingsStore, SettingsVersionConflictError } from "../src/storage/settings.ts";

test("settings have persisted defaults and versioned updates across connections", () => {
  const directory = mkdtempSync(join(process.cwd(), ".settings-test-"));
  const path = join(directory, "factory.sqlite");
  let first = new SettingsStore(path);
  const second = new SettingsStore(path);

  try {
    const defaults = {
      version: 1,
      maxConcurrent: 2,
      enabledProviders: ["claude", "codex", "copilot"],
      deliveryMode: "manual",
      maxAttempts: 3,
    };
    expect(first.get()).toEqual(defaults);
    const updated = first.update({ version: 1, maxConcurrent: 32, enabledProviders: [] });
    expect(updated).toEqual({ ...defaults, version: 2, maxConcurrent: 32, enabledProviders: [] });
    expect(() => second.update({ version: 1, maxConcurrent: 1, enabledProviders: ["claude"] })).toThrow(
      SettingsVersionConflictError,
    );
    expect(second.get()).toEqual(updated);
    const resumed = second.update({ version: 2, maxConcurrent: 1, enabledProviders: ["codex"] });
    first.close();
    first = new SettingsStore(path);
    expect(first.get()).toEqual(resumed);
  } finally {
    first.close();
    second.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("simultaneous updates from the same version have exactly one winner", async () => {
  const directory = mkdtempSync(join(process.cwd(), ".settings-cas-test-"));
  const path = join(directory, "factory.sqlite");
  const store = new SettingsStore(path);
  const moduleUrl = new URL("../src/storage/settings.ts", import.meta.url).href;
  const workers = [1, 3].map(
    (maxConcurrent) =>
      new Worker(
        `
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { SettingsStore } = await import(workerData.moduleUrl);
      const store = new SettingsStore(workerData.path);
      parentPort.once("message", () => {
        try {
          parentPort.postMessage({ settings: store.update({
            version: 1, maxConcurrent: workerData.maxConcurrent, enabledProviders: ["claude"]
          }) });
        } catch (error) {
          parentPort.postMessage({ error: error.name });
        } finally {
          store.close();
          parentPort.close();
        }
      });
      parentPort.postMessage("ready");
    })().catch((error) => { throw error; });
  `,
        { eval: true, execArgv: [], workerData: { moduleUrl, path, maxConcurrent } },
      ),
  );

  try {
    await Promise.all(workers.map((worker) => once(worker, "message")));
    const results = workers.map((worker) => once(worker, "message"));
    workers.forEach((worker) => worker.postMessage("start"));
    const outcomes = (await Promise.all(results)).map(([result]) => result);
    const winners = outcomes.filter((outcome) => outcome.settings);
    expect(winners).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.error === "SettingsVersionConflictError")).toHaveLength(1);
    expect(store.get()).toEqual(winners[0].settings);
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("settings updates reject invalid values and cannot change delivery mode", () => {
  const store = new SettingsStore(":memory:");
  const valid = { version: 1, maxConcurrent: 2, enabledProviders: ["claude"] };
  const invalid = [
    { ...valid, maxConcurrent: 0 },
    { ...valid, maxConcurrent: 33 },
    { ...valid, maxConcurrent: 1.5 },
    { ...valid, version: 0 },
    { ...valid, version: 1.5 },
    { ...valid, enabledProviders: ["claude", "claude"] },
    { ...valid, enabledProviders: ["other"] },
    { ...valid, deliveryMode: "automatic" },
    { ...valid, maxAttempts: 0 },
    { ...valid, maxAttempts: 21 },
  ];

  try {
    for (const input of invalid) {
      expect(() => store.update(input as Parameters<SettingsStore["update"]>[0])).toThrow();
    }

    expect(store.get()).toEqual({
      version: 1,
      maxConcurrent: 2,
      enabledProviders: ["claude", "codex", "copilot"],
      deliveryMode: "manual",
      maxAttempts: 3,
    });
  } finally {
    store.close();
  }
});

test("v7 migration adds settings without changing existing records", () => {
  const directory = mkdtempSync(join(process.cwd(), ".settings-migration-test-"));
  const path = join(directory, "factory.sqlite");

  try {
    const old = openDatabase(path);
    old.exec(`
      INSERT INTO jobs (id, repository_id, title, description, provider, worker_id, state, version, created_at) VALUES ('job', 'repo', 'Existing', '', 'claude', NULL, 'queued', 1, 'now');
      INSERT INTO job_events VALUES ('job', 1, 'created', 'null', 'now');
      DROP TABLE execution_settings;
      PRAGMA user_version = 7;
    `);
    const jobs = old.prepare("SELECT * FROM jobs").all();
    const events = old.prepare("SELECT * FROM job_events").all();
    old.close();

    const migrated = openDatabase(path);

    try {
      expect(migrated.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: currentVersion });
      expect(migrated.prepare("SELECT * FROM jobs").all()).toEqual(jobs);
      expect(migrated.prepare("SELECT * FROM job_events").all()).toEqual(events);
      expect(migrated.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }

    const settings = new SettingsStore(path);
    expect(settings.get()).toMatchObject({ version: 1, maxConcurrent: 2, deliveryMode: "manual" });
    settings.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed v8 migration rolls back without changing existing data", () => {
  const directory = mkdtempSync(join(process.cwd(), ".settings-migration-test-"));
  const path = join(directory, "factory.sqlite");

  try {
    const old = openDatabase(path);
    old.exec(`
      DROP TABLE execution_settings;
      CREATE TABLE execution_settings (marker TEXT NOT NULL);
      INSERT INTO execution_settings VALUES ('untouched');
      PRAGMA user_version = 7;
    `);
    old.close();
    expect(() => openDatabase(path)).toThrow(/already exists/);
    const check = new DatabaseSync(path);

    try {
      expect(check.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 7 });
      expect(check.prepare("SELECT * FROM execution_settings").all()).toEqual([{ marker: "untouched" }]);
    } finally {
      check.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the delivery mode is kept when omitted, can be changed, and can be set to merging, but not to unknown modes", () => {
  const directory = mkdtempSync(join(process.cwd(), ".settings-test-"));
  const store = new SettingsStore(join(directory, "factory.sqlite"));

  try {
    const base = { maxConcurrent: 2, enabledProviders: ["claude" as const] };
    const opened = store.update({ ...base, version: 1, deliveryMode: "open_pr" });

    expect(opened.deliveryMode).toBe("open_pr");
    expect(store.update({ ...base, version: 2 }).deliveryMode).toBe("open_pr");
    expect(() => store.update({ ...base, version: 3, deliveryMode: "merge_everything" as never })).toThrow();
    expect(store.get().deliveryMode).toBe("open_pr");
    expect(store.update({ ...base, version: 3, deliveryMode: "auto_merge" }).deliveryMode).toBe("auto_merge");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
