import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { factoryCommit } from "../src/build-info.ts";
import { factoryInfo, infoLine } from "../src/server/factory-info.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { FactoryProcessStore } from "../src/storage/factory-processes.ts";
import { migration } from "../src/storage/migrations/076-factory-processes.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const sha = "60de6eb4bb460fcfee7fb77e84634fb147c4e552";
let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-info-"));
  path = join(dir, "factory.sqlite");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("the commit comes from the image, and anything that is not a commit reads as unknown", () => {
  expect(factoryCommit({ FACTORY_COMMIT: sha })).toBe(sha);
  expect(factoryCommit({ FACTORY_COMMIT: sha.toUpperCase() })).toBe(sha);
  expect(factoryCommit({})).toBe("unknown");
  expect(factoryCommit({ FACTORY_COMMIT: "unknown" })).toBe("unknown");
  expect(factoryCommit({ FACTORY_COMMIT: "main; rm -rf /" })).toBe("unknown");
  expect(factoryCommit({ FACTORY_COMMIT: "60de6eb" })).toBe("unknown");
});

test("the worker's commit is kept, and a poll a few seconds later writes nothing new", () => {
  const store = new FactoryProcessStore(path);

  try {
    expect(store.worker()).toBeNull();
    store.workerSeen(sha, "2026-12-19T10:00:00.000Z");
    expect(store.worker()).toEqual({ commit: sha, seenAt: "2026-12-19T10:00:00.000Z" });

    // Claims come every few seconds: only a new commit, or a minute gone by, is worth a write.
    store.workerSeen(sha, "2026-12-19T10:00:05.000Z");
    expect(store.worker()?.seenAt).toBe("2026-12-19T10:00:00.000Z");
    store.workerSeen(sha, "2026-12-19T10:01:01.000Z");
    expect(store.worker()?.seenAt).toBe("2026-12-19T10:01:01.000Z");

    const other = "1111111111111111111111111111111111111111";
    store.workerSeen(other, "2026-12-19T10:01:02.000Z");
    expect(store.worker()).toEqual({ commit: other, seenAt: "2026-12-19T10:01:02.000Z" });
  } finally {
    store.close();
  }
});

test("the processes migration is safe to run twice", () => {
  const db = openDatabase(path);

  try {
    migration.up(db);
    migration.up(db);
  } finally {
    db.close();
  }
});

test("a worker's claim records the commit it sends, and a malformed one is ignored", async () => {
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const processes = new FactoryProcessStore(path);
  const handle = createWorkerApi({
    claims,
    workerSeen: (commit) => processes.workerSeen(commit, "2026-12-19T10:00:00.000Z"),
  });
  const claim = (credential: string, commit?: string) =>
    handle(
      "claim",
      new Request("https://factory.example/api/v1/workers/claim", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${credential}`,
          ...(commit === undefined ? {} : { "x-factory-commit": commit }),
        },
        body: JSON.stringify({ requestId: randomUUID() }),
      }),
    );

  try {
    const enrollment = workers.issueEnrollment({ name: "worker", providers: ["claude"] });
    const { credential } = workers.redeemEnrollment(enrollment.token);

    expect((await claim(credential, "not a commit")).status).toBe(200);
    expect(processes.worker()).toBeNull();

    expect((await claim(credential, sha)).status).toBe(200);
    expect(processes.worker()?.commit).toBe(sha);

    // Nothing is recorded for a request that does not come from a worker.
    const before = processes.worker();
    expect((await claim("worker_bad", "2222222222222222222222222222222222222222")).status).toBe(401);
    expect(processes.worker()).toEqual(before);
  } finally {
    processes.close();
    workers.close();
    claims.close();
  }
});

test("the info answer names what the dashboard and the worker each run", () => {
  expect(
    factoryInfo({
      commit: sha,
      startedAt: "2026-12-19T10:09:42.000Z",
      worker: { commit: sha, seenAt: "2026-12-19T10:10:00.000Z" },
    }),
  ).toEqual({
    dashboard: { commit: sha, startedAt: "2026-12-19T10:09:42.000Z" },
    worker: { commit: sha, seenAt: "2026-12-19T10:10:00.000Z" },
  });
  expect(factoryInfo({ commit: "unknown", startedAt: "2026-12-19T10:09:42.000Z", worker: null }).worker).toBeNull();
});

test("GET /api/v1/info answers a signed-in owner and nobody else", async () => {
  const { createAdminApi } = await import("../src/server/admin/api.ts");
  const { JobStore } = await import("../src/storage/jobs.ts");
  const { RepositoryStore } = await import("../src/storage/repositories.ts");
  const { SettingsStore } = await import("../src/storage/settings.ts");
  const jobs = new JobStore(path);
  const info = () => factoryInfo({ commit: sha, startedAt: "2026-12-19T10:09:42.000Z", worker: null });
  const admin = (signedIn: boolean) =>
    createAdminApi({
      auth: { authenticate: () => (signedIn ? {} : null), hasTrustedOrigin: () => true },
      jobs,
      workers: new WorkerCredentialStore(path),
      repositories: new RepositoryStore(path),
      settings: new SettingsStore(path),
      info,
      isIdempotencyConflict: () => false,
    });

  try {
    const response = await admin(true)("getInfo", new Request("https://f.example/api/v1/info"));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(info());
    expect((await admin(false)("getInfo", new Request("https://f.example/api/v1/info"))).status).toBe(401);
    expect(
      (await admin(true)("getInfo", new Request("https://f.example/api/v1/info", { method: "POST" }))).status,
    ).toBe(405);
  } finally {
    jobs.close();
  }
});

test("one line says what runs, and says so when the worker runs something else", () => {
  const other = "1111111111111111111111111111111111111111";
  const at = "2026-12-19T10:10:00.000Z";
  const line = (dashboard: string, worker: string | null) =>
    infoLine(factoryInfo({ commit: dashboard, startedAt: at, worker: worker ? { commit: worker, seenAt: at } : null }));

  expect(line(sha, sha)).toBe("The factory runs 60de6eb.");
  expect(line(sha, other)).toBe("The dashboard runs 60de6eb and the worker 1111111.");
  expect(line(sha, null)).toBe("The dashboard runs 60de6eb. The worker has not said what it runs yet.");
  expect(line("unknown", sha)).toBe("The dashboard runs an unknown commit and the worker 60de6eb.");
});
