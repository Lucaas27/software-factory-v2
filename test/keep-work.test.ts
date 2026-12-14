import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function factory() {
  const dir = mkdtempSync(join(tmpdir(), "factory-keep-work-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  cleanups.push(() => {
    settings.close();
    repositories.close();
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  });
  repositories.create({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  settings.update({ version: 1, maxConcurrent: 2, enabledProviders: ["claude"], deliveryMode: "auto_merge" });
  const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: ["claude"] }).token);
  const workerApi = createWorkerApi({ claims });
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    isIdempotencyConflict: () => false,
  });
  const { job } = jobs.create({
    repositoryId: "github:acme/app",
    title: "Test job",
    description: "",
    provider: "claude",
    workerId: null,
  });

  const claim = () => claims.claimForCredential(credential, randomUUID(), ["claude"])!;

  async function report(lease: ReturnType<typeof claim>, body: object) {
    const response = await workerApi(
      "report",
      new Request("https://f.example", {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ attemptId: lease.attemptId, generation: lease.generation, ...body }),
      }),
    );
    expect(response.status).toBe(200);
  }

  async function finish(state: "ready" | "failed", delivery?: "failed" | "open" | "leaked") {
    const lease = claim();
    await report(lease, { state: "working" });
    await report(lease, { state: "verifying" });
    await report(lease, {
      state,
      ...(delivery
        ? {
            delivery: {
              status: delivery === "open" ? "pull_request_open" : "failed",
              branch: "feat/test-job-abcdef12",
              headSha: delivery !== "open" ? null : "a".repeat(40),
              pullRequestUrl: delivery !== "open" ? null : "https://github.com/acme/app/pull/1",
              pullRequestNumber: delivery !== "open" ? null : 1,
              detail: delivery === "leaked" ? "Not pushed: a commit holds the value of KEY." : "d",
            },
          }
        : {}),
    });

    return lease;
  }

  const current = () => jobs.get(job.id)!;

  async function call(action: "redeliverJob" | "sendBackJob" | "setJobState", body: object) {
    return admin(
      action,
      new Request("https://f.example/x", {
        method: action === "setJobState" ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: current().version, ...body }),
      }),
      { id: job.id },
    );
  }

  return { jobs, claim, report, finish, current, call };
}

test("a failed delivery can be tried again: the next attempt only sends the saved commits", async () => {
  const f = factory();
  await f.finish("ready", "failed");

  expect((await f.call("redeliverJob", {})).status).toBe(200);
  expect(f.current().state).toBe("queued");

  const next = f.claim();
  expect(next).toMatchObject({ redeliver: { generation: 1, headSha: null }, expectsWork: true });
  expect(next.startOver).toBeUndefined();
});

test("delivery can be tried again only for a job in review whose delivery failed", async () => {
  const f = factory();
  expect((await f.call("redeliverJob", {})).status).toBe(409);

  await f.finish("ready", "open");
  expect((await f.call("redeliverJob", {})).status).toBe(409);
});

test("the request to deliver again ends with that attempt", async () => {
  const f = factory();
  await f.finish("ready", "failed");
  await f.call("redeliverJob", {});
  await f.finish("ready", "failed");

  expect((await f.call("sendBackJob", { feedback: "Use blue." })).status).toBe(200);
  const next = f.claim();
  expect(next.redeliver).toBeUndefined();
  expect(next.expectsWork).toBe(true);
});

test("sending back can ask to start over, until the new attempt has begun", async () => {
  const f = factory();
  await f.finish("ready");

  expect((await f.call("sendBackJob", { feedback: "Again.", startOver: true })).status).toBe(200);
  const next = f.claim();
  expect(next.startOver).toBe(true);
  expect(next.expectsWork).toBeUndefined();

  // Once it has its own branch, a later attempt carries on from that one.
  await f.report(next, { state: "working" });
  await f.report(next, { state: "failed" });
  expect((await f.call("setJobState", { state: "queued" })).status).toBe(200);
  expect(f.claim().startOver).toBeUndefined();
});

test("a retry can start over, and by default does not", async () => {
  const f = factory();
  await f.finish("failed");

  expect((await f.call("setJobState", { state: "queued", startOver: true })).status).toBe(200);
  expect(f.claim().startOver).toBe(true);
});

test("a redelivery that could not run is retried as a redelivery, never as an agent run", async () => {
  const f = factory();
  await f.finish("ready", "failed");
  await f.call("redeliverJob", {});
  await f.report(f.claim(), { state: "failed" });
  expect(f.current().state).toBe("failed");

  expect((await f.call("setJobState", { state: "queued" })).status).toBe(200);
  expect(f.claim()).toMatchObject({ redeliver: { generation: 1 } });
});

test("work refused for holding a secret is never sent again; sending it back starts over", async () => {
  const f = factory();
  await f.finish("ready", "leaked");

  expect((await f.call("redeliverJob", {})).status).toBe(409);
  expect((await f.call("sendBackJob", { feedback: "Read it from the environment." })).status).toBe(200);
  expect(f.claim().startOver).toBe(true);
});

test("asking to start over holds until an attempt has really begun", async () => {
  const f = factory();
  await f.finish("failed");
  await f.call("setJobState", { state: "queued", startOver: true });
  await f.report(f.claim(), { state: "failed" });

  await f.call("setJobState", { state: "queued" });
  expect(f.claim().startOver).toBe(true);
});

test("feedback stays with the job until an attempt that had it is finished", async () => {
  const f = factory();
  await f.finish("ready");
  await f.call("sendBackJob", { feedback: "Use blue." });
  await f.finish("failed");
  await f.call("setJobState", { state: "queued" });

  expect(f.claim().feedback).toBe("Use blue.");
});
