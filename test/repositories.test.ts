import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { expect, test } from "vitest";
import { type ListRepositoriesInput, RepositoryConflictError, repositoryInput } from "../src/repositories/model.ts";
import { RepositoryService } from "../src/repositories/service.ts";
import { openDatabase } from "../src/storage/database.ts";
import { currentVersion } from "../src/storage/migrations/index.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";

const github = {
  provider: "github" as const,
  owner: "Factory-Team",
  name: "Control_Plane",
  defaultBranch: "main",
};

test("registrations persist stable factory IDs without issues, paths or credentials", () => {
  const directory = mkdtempSync(join(process.cwd(), ".repositories-test-"));
  const path = join(directory, "factory.sqlite");
  let store = new RepositoryStore(path);

  try {
    const service = new RepositoryService(store);
    expect(service.list()).toEqual([]);
    const first = service.create(github);
    const second = service.create({
      provider: "bitbucket",
      owner: "factory-workspace",
      name: "worker",
      defaultBranch: "release/2026",
    });

    expect(first).toMatchObject(github);
    expect(first.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(first.id).not.toBe(second.id);
    expect(service.get(randomUUID())).toBeNull();
    expect(() => service.get("github:owner/repository")).toThrow();

    store.close();
    store = new RepositoryStore(path);
    expect(store.get(first.id)).toEqual(first);
    expect(store.get(second.id)).toEqual(second);
    expect(store.list()).toEqual([second, first]);

    const inspector = new DatabaseSync(path);

    try {
      expect(inspector.prepare("SELECT COUNT(*) AS count FROM jobs").get()).toMatchObject({ count: 0 });
      expect(inspector.prepare("SELECT COUNT(*) AS count FROM external_issues").get()).toMatchObject({ count: 0 });
    } finally {
      inspector.close();
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("uniqueness is case-insensitive, provider-scoped and safe across connections", () => {
  const directory = mkdtempSync(join(process.cwd(), ".repositories-test-"));
  const path = join(directory, "factory.sqlite");
  const first = new RepositoryStore(path);
  const second = new RepositoryStore(path);

  try {
    const original = first.create(github);
    expect(() =>
      second.create({
        ...github,
        owner: "factory-team",
        name: "control_plane",
        defaultBranch: "different",
      }),
    ).toThrow(RepositoryConflictError);
    expect(second.get(original.id)).toEqual(original);
    expect(second.create({ ...github, provider: "bitbucket" }).id).not.toBe(original.id);
    expect(second.create({ ...github, owner: "Another-Team" }).id).not.toBe(original.id);
    expect(first.list()).toHaveLength(3);

    const inspector = new DatabaseSync(path);

    try {
      expect(() =>
        inspector
          .prepare(`
        INSERT INTO repositories (id, provider, owner, name, default_branch, created_at)
        VALUES (?, 'github', 'FACTORY-TEAM', 'CONTROL_PLANE', 'main', ?)
      `)
          .run(randomUUID(), new Date().toISOString()),
      ).toThrow(/UNIQUE/);
    } finally {
      inspector.close();
    }
  } finally {
    second.close();
    first.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("repository validation rejects URLs, credentials, paths and malformed Git branch names", () => {
  const invalid = [
    { ...github, provider: "gitlab" },
    { ...github, owner: "" },
    { ...github, owner: "https://github.com/owner" },
    { ...github, owner: "owner/repo" },
    { ...github, name: ".." },
    { ...github, name: "repo?token=secret" },
    { ...github, token: "secret" },
    { ...github, path: "C:\\work\\repo" },
    { ...github, id: randomUUID() },
    ...[
      "",
      " ",
      "-main",
      "HEAD:main",
      "a..b",
      "a//b",
      "/main",
      "a/",
      ".main",
      "a.lock/b",
      "a.",
      "a\\b",
      "a@{b",
      "a\nb",
      "@",
      "a[b",
    ].map((defaultBranch) => ({ ...github, defaultBranch })),
  ];
  const store = new RepositoryStore(":memory:");
  const service = new RepositoryService(store);

  try {
    for (const input of invalid) {
      expect(repositoryInput.safeParse(input).success, JSON.stringify(input)).toBe(false);
      expect(() => service.create(input as typeof github)).toThrow();
      expect(() => store.create(input as typeof github)).toThrow();
      expect(() => service.ensure(input as typeof github)).toThrow();
      expect(() => store.ensure(input as typeof github)).toThrow();
    }

    expect(store.list()).toEqual([]);
    expect(
      service.create({
        ...github,
        owner: " Factory-Team ",
        name: " Control_Plane ",
        defaultBranch: "feature/é-123",
      }),
    ).toMatchObject({ ...github, defaultBranch: "feature/é-123" });
  } finally {
    store.close();
  }
});

test("ensure replays the original record but rejects a different branch without changing create", () => {
  const directory = mkdtempSync(join(process.cwd(), ".repositories-test-"));
  const path = join(directory, "factory.sqlite");
  let store = new RepositoryStore(path);

  try {
    const service = new RepositoryService(store);
    const original = service.ensure(github);
    expect(service.ensure(github)).toEqual(original);
    expect(
      service.ensure({
        ...github,
        owner: "factory-team",
        name: "control_plane",
      }),
    ).toEqual(original);
    expect(() => service.ensure({ ...github, defaultBranch: "Main" })).toThrow(RepositoryConflictError);
    expect(() => service.create(github)).toThrow(RepositoryConflictError);
    expect(service.get(original.id)).toEqual(original);
    expect(service.list()).toEqual([original]);

    store.close();
    store = new RepositoryStore(path);
    expect(store.ensure(github)).toEqual(original);
    expect(store.ensure({ ...github, provider: "bitbucket" }).id).not.toBe(original.id);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  ["main", "main"],
  ["main", "develop"],
])("simultaneous ensure requests with branches %s and %s cannot create conflicting records", async (first, second) => {
  const directory = mkdtempSync(join(process.cwd(), ".repositories-test-"));
  const path = join(directory, "factory.sqlite");
  const store = new RepositoryStore(path);
  const moduleUrl = new URL("../src/storage/repositories.ts", import.meta.url).href;
  const workers = [first, second].map(
    (defaultBranch) =>
      new Worker(
        `
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { RepositoryStore } = await import(workerData.moduleUrl);
      const store = new RepositoryStore(workerData.path);
      parentPort.once("message", () => {
        try {
          parentPort.postMessage({ repository: store.ensure(workerData.input) });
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
        { eval: true, execArgv: [], workerData: { moduleUrl, path, input: { ...github, defaultBranch } } },
      ),
  );

  try {
    await Promise.all(workers.map((worker) => once(worker, "message")));
    const pending = workers.map((worker) => once(worker, "message"));

    for (const worker of workers) {
      worker.postMessage("start");
    }

    const results = (await Promise.all(pending)).map(([result]) => result);
    const repositories = results.flatMap((result) => (result.repository ? [result.repository] : []));
    expect(store.list()).toHaveLength(1);

    if (first === second) {
      expect(repositories).toHaveLength(2);
      expect(repositories[0]).toEqual(repositories[1]);
    } else {
      expect(repositories).toHaveLength(1);
      expect(results.filter((result) => result.error === "RepositoryConflictError")).toHaveLength(1);
    }

    expect(store.list()).toEqual([repositories[0]]);
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("listPage validates bounds, defaults to 50 and caps each page at 100", () => {
  const store = new RepositoryStore(":memory:");
  const service = new RepositoryService(store);

  try {
    expect(service.listPage()).toEqual({ repositories: [], nextCursor: null });

    for (let index = 0; index < 103; index += 1) {
      store.create({ ...github, name: `repo-${index}` });
    }

    const sorted = store.list().sort((left, right) => left.id.localeCompare(right.id));
    const first = service.listPage();
    expect(first.repositories).toEqual(sorted.slice(0, 50));
    expect(first.nextCursor).toBe(sorted[49].id);
    const second = service.listPage({ cursor: first.nextCursor! });
    expect(second.repositories).toEqual(sorted.slice(50, 100));
    expect(second.nextCursor).toBe(sorted[99].id);
    const final = service.listPage({ cursor: second.nextCursor! });
    expect(final).toEqual({ repositories: sorted.slice(100), nextCursor: null });
    expect(service.listPage({ limit: 100 }).repositories).toEqual(sorted.slice(0, 100));
    expect(service.listPage({ limit: 1 }).repositories).toEqual(sorted.slice(0, 1));
    expect(store.list()).toHaveLength(103);

    const invalid = [
      { limit: 0 },
      { limit: -1 },
      { limit: 101 },
      { limit: 1.5 },
      { limit: "10" },
      { limit: Number.NaN },
      { cursor: "" },
      { cursor: "not-a-uuid" },
      { cursor: null },
      { extra: true },
    ];

    for (const input of invalid) {
      expect(() => service.listPage(input as ListRepositoriesInput)).toThrow();
      expect(() => store.listPage(input as ListRepositoriesInput)).toThrow();
    }
  } finally {
    store.close();
  }
});

test("UUID cursors remain stable across inserts before and after the current page", () => {
  const directory = mkdtempSync(join(process.cwd(), ".repositories-test-"));
  const path = join(directory, "factory.sqlite");
  const store = new RepositoryStore(path);
  const writer = new DatabaseSync(path);
  const id = (value: number) => `abcdef00-0000-4000-8000-${value.toString().padStart(12, "0")}`;
  const insert = (value: number) =>
    writer
      .prepare(`
    INSERT INTO repositories (id, provider, owner, name, default_branch, created_at)
    VALUES (?, 'github', 'owner', ?, 'main', ?)
  `)
      .run(id(value), `repo-${value}`, new Date().toISOString());

  try {
    [2, 4, 6].forEach(insert);
    const first = store.listPage({ limit: 2 });
    expect(first.repositories.map((repository) => repository.id)).toEqual([id(2), id(4)]);
    expect(first.nextCursor).toBe(id(4));

    [1, 3, 5, 7].forEach(insert);
    const second = store.listPage({ limit: 2, cursor: first.nextCursor!.toUpperCase() });
    expect(second.repositories.map((repository) => repository.id)).toEqual([id(5), id(6)]);
    expect(second.nextCursor).toBe(id(6));
    const final = store.listPage({ limit: 2, cursor: second.nextCursor! });
    expect(final.repositories.map((repository) => repository.id)).toEqual([id(7)]);
    expect(final.nextCursor).toBeNull();
    expect(store.listPage({ limit: 2, cursor: id(7) })).toEqual({ repositories: [], nextCursor: null });
    expect(store.listPage({ limit: 100 }).repositories.map((repository) => repository.id)).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map(id),
    );
    expect(store.listPage({ limit: 2, cursor: id(5) }).nextCursor).toBeNull();
  } finally {
    writer.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("v5 migration preserves every existing record and does not invent repositories from jobs", () => {
  const directory = mkdtempSync(join(process.cwd(), ".repositories-test-"));
  const path = join(directory, "factory.sqlite");
  const tables = [
    "jobs",
    "external_issues",
    "job_events",
    "auth_sessions",
    "auth_configuration",
    "job_attempts",
    "workers",
    "worker_enrollments",
  ];

  try {
    const original = openDatabase(path);
    let before: unknown[];

    try {
      original.exec(`
        INSERT INTO jobs (id, repository_id, title, description, provider, worker_id, state, version, created_at) VALUES ('job', 'github:legacy/repo', 'Existing', '', 'claude', 'worker', 'claimed', 1, 'now');
        INSERT INTO external_issues VALUES ('github:legacy/repo', 'github', 'issue', 'https://example.com', 'job');
        INSERT INTO job_events VALUES ('job', 1, 'created', 'null', 'now');
        INSERT INTO auth_sessions VALUES ('hash', 'github', '123', NULL, 1, 2);
        INSERT INTO auth_configuration VALUES (1, 'fingerprint');
        INSERT INTO job_attempts (id, job_id, generation, worker_id, request_id, state, lease_expires_at, created_at, updated_at) VALUES ('attempt', 'job', 1, 'worker', 'request', 'claimed', 2, 1, 1);
        INSERT INTO workers VALUES ('worker', 'Worker', '["claude"]', 'credential-hash', 1, NULL);
        INSERT INTO worker_enrollments VALUES ('enrollment-hash', 'worker', 2, NULL);
        DROP TABLE execution_settings;
        DROP TABLE manual_job_requests;
        DROP TABLE repositories;
        PRAGMA user_version = 5;
      `);
      before = tables.map((table) => original.prepare(`SELECT * FROM ${table}`).all());
    } finally {
      original.close();
    }

    const migrated = openDatabase(path);

    try {
      expect(migrated.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: currentVersion });
      expect(tables.map((table) => migrated.prepare(`SELECT * FROM ${table}`).all())).toEqual(before);
      expect(migrated.prepare("SELECT * FROM repositories").all()).toEqual([]);
      expect(migrated.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }

    const store = new RepositoryStore(path);

    try {
      const repository = store.create(github);
      expect(store.get(repository.id)).toEqual(repository);
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a conflicting v5 schema fails migration without changing its version or records", () => {
  const directory = mkdtempSync(join(process.cwd(), ".repositories-test-"));
  const path = join(directory, "factory.sqlite");

  try {
    const original = openDatabase(path);

    try {
      original.exec(`
        DROP TABLE repositories;
        CREATE TABLE repositories (marker TEXT NOT NULL);
        INSERT INTO repositories VALUES ('untouched');
        PRAGMA user_version = 5;
      `);
    } finally {
      original.close();
    }

    expect(() => openDatabase(path)).toThrow(/already exists/);
    const check = new DatabaseSync(path);

    try {
      expect(check.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 5 });
      expect(check.prepare("SELECT * FROM repositories").all()).toEqual([{ marker: "untouched" }]);
    } finally {
      check.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
