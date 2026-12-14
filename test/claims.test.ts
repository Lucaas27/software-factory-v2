import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, test } from "vitest";
import { jobPass } from "../src/gateway/pass.ts";
import {
  ClaimRequestConflictError,
  ClaimStore,
  type Lease,
  LeaseLostError,
  WorkerCapabilityMismatchError,
} from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { RepositorySecretStore } from "../src/storage/repository-secrets.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerAuthenticationError, WorkerCredentialStore } from "../src/workers/credentials.ts";

const jobInput = {
  repositoryId: "github:owner/repo",
  title: "Test job",
  description: "",
  provider: "claude" as const,
  workerId: null,
};

function leaseReference(lease: Lease) {
  return {
    attemptId: lease.attemptId,
    generation: lease.generation,
    workerId: lease.workerId,
  };
}

test("authenticated claims narrow registered capabilities without expanding them or replaying a different provider", () => {
  const dir = mkdtempSync(join(process.cwd(), ".factory-claim-providers-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);

  try {
    const enrollment = workers.issueEnrollment({ name: "worker", providers: ["claude", "codex"] });
    const { credential } = workers.redeemEnrollment(enrollment.token);
    const claude = jobs.create(jobInput).job;
    const codex = jobs.create({ ...jobInput, provider: "codex" }).job;
    settings.update({ version: 1, maxConcurrent: 2, enabledProviders: ["codex"] });
    expect(claims.claimForCredential(credential, randomUUID(), ["claude"])).toBeNull();
    const requestId = randomUUID();
    const codexLease = claims.claimForCredential(credential, requestId, ["codex"])!;
    expect(codexLease.job.id).toBe(codex.id);
    expect(claims.claimForCredential(credential, requestId, ["codex"])).toEqual(codexLease);
    expect(() => claims.claimForCredential(credential, requestId, ["claude"])).toThrow(ClaimRequestConflictError);
    expect(() => claims.claimForCredential(credential, randomUUID(), ["claude", "copilot"])).toThrow(
      WorkerCapabilityMismatchError,
    );
    expect(() => claims.claimForCredential(credential, randomUUID(), [])).toThrow();
    expect(() => claims.claimForCredential(credential, randomUUID(), ["claude", "claude"])).toThrow();
    expect(() => claims.claimForCredential("invalid", randomUUID(), ["claude"])).toThrow(WorkerAuthenticationError);
    expect(jobs.get(claude.id)?.state).toBe("queued");

    settings.update({ version: 2, maxConcurrent: 2, enabledProviders: ["claude", "codex"] });
    const defaultLease = claims.claimForCredential(credential, randomUUID())!;
    expect(defaultLease.job.id).toBe(claude.id);
    expect(workers.revoke(enrollment.worker.id)).toBe(true);
    expect(() => claims.claimForCredential(credential, randomUUID(), ["claude"])).toThrow(WorkerAuthenticationError);
  } finally {
    settings.close();
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settings pause and route new claims without interrupting existing leases", () => {
  const dir = mkdtempSync(join(process.cwd(), ".factory-claim-settings-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const settings = new SettingsStore(path);
  const request = { workerId: "worker", requestId: randomUUID(), providers: ["claude" as const, "codex" as const] };
  const next = () => claims.claimNext({ ...request, requestId: randomUUID() });

  try {
    const claude = jobs.create(jobInput).job;
    const codex = jobs.create({ ...jobInput, provider: "codex" }).job;
    settings.update({ version: 1, maxConcurrent: 2, enabledProviders: ["codex"] });
    const first = claims.claimNext(request)!;
    expect(first.job.id).toBe(codex.id);
    expect(next()).toBeNull();
    settings.update({ version: 2, maxConcurrent: 1, enabledProviders: [] });
    expect(claims.claimNext(request)).toEqual(first);
    expect(next()).toBeNull();
    expect(claims.heartbeat(leaseReference(first))).toBeGreaterThanOrEqual(first.expiresAt);
    expect(claims.reportState(leaseReference(first), "working").state).toBe("working");
    settings.update({ version: 3, maxConcurrent: 1, enabledProviders: ["claude"] });
    expect(next()).toBeNull();
    settings.update({ version: 4, maxConcurrent: 2, enabledProviders: ["claude"] });
    expect(next()?.job.id).toBe(claude.id);
  } finally {
    settings.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("configured capacity can increase above the default, with an optional stricter local cap", () => {
  const dir = mkdtempSync(join(process.cwd(), ".factory-claim-capacity-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const limited = new ClaimStore(path, { maxConcurrent: 3 });
  const settings = new SettingsStore(path);
  const next = (store: ClaimStore) =>
    store.claimNext({
      workerId: "worker",
      requestId: randomUUID(),
      providers: ["claude"],
    });

  try {
    for (let index = 0; index < 5; index++) {
      jobs.create(jobInput);
    }

    expect(next(claims)).not.toBeNull();
    expect(next(claims)).not.toBeNull();
    expect(next(claims)).toBeNull();
    settings.update({ version: 1, maxConcurrent: 4, enabledProviders: ["claude"] });
    expect(next(limited)).not.toBeNull();
    expect(next(limited)).toBeNull();
    expect(next(claims)).not.toBeNull();
    expect(next(claims)).toBeNull();
    settings.update({ version: 2, maxConcurrent: 1, enabledProviders: ["claude"] });
    expect(next(limited)).toBeNull();
  } finally {
    settings.close();
    limited.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent workers cannot both claim the same job", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-claims-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const job = jobs.create(jobInput).job;
  const signal = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const gate = new Int32Array(signal);
  let ready = 0;

  function run(workerId: string): Promise<Lease | null> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./fixtures/claim-worker.ts", import.meta.url), {
        workerData: { path, workerId, requestId: randomUUID(), signal },
      });

      worker.on("message", (message: { kind: string; lease?: Lease | null }) => {
        if (message.kind === "ready") {
          ready++;

          if (ready === 2) {
            Atomics.store(gate, 0, 1);
            Atomics.notify(gate, 0);
          }
        } else if (message.kind === "result") {
          resolve(message.lease ?? null);
        }
      });
      worker.on("error", reject);
      worker.on("exit", (code) => {
        if (code !== 0) {
          reject(new Error(`Worker exited with code ${code}`));
        }
      });
    });
  }

  try {
    const results = await Promise.all([run("worker-a"), run("worker-b")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(jobs.get(job.id)?.state).toBe("claimed");
    expect(jobs.events(job.id)).toHaveLength(2);
  } finally {
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claims respect placement, capability, capacity and idempotent retries", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-claim-routing-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path, { maxConcurrent: 1 });

  try {
    const job = jobs.create({ ...jobInput, workerId: "specific-worker" }).job;
    const requestId = randomUUID();
    const request = { workerId: "specific-worker", requestId, providers: ["claude" as const] };

    expect(claims.claimNext({ ...request, workerId: "other-worker" })).toBeNull();
    expect(claims.claimNext({ ...request, providers: ["codex"] })).toBeNull();
    const claimed = claims.claimNext(request);
    expect(claimed?.job.id).toBe(job.id);
    expect(claims.claimNext(request)).toEqual(claimed);
    expect(claims.claimNext({ ...request, requestId: randomUUID() })).toBeNull();
    expect(() => jobs.transition(job.id, claimed!.job.version, "working")).toThrow("fenced transition");
  } finally {
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expired work is interrupted, not restarted, and stale generations cannot report", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-claim-expiry-"));
  const path = join(dir, "factory.sqlite");
  let now = 1_800_000_000_000;
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path, { now: () => now, leaseMs: 5_000, maxConcurrent: 1 });

  try {
    const job = jobs.create(jobInput).job;
    const request = { workerId: "worker-a", requestId: randomUUID(), providers: ["claude" as const] };
    const first = claims.claimNext(request)!;
    const firstReference = leaseReference(first);
    expect(claims.reportState(firstReference, "working").state).toBe("working");

    now = first.expiresAt;
    expect(() => claims.heartbeat(firstReference)).toThrow(LeaseLostError);
    expect(() => claims.claimNext(request)).toThrow(LeaseLostError);
    expect(jobs.get(job.id)?.state).toBe("interrupted");
    expect(claims.claimNext({ ...request, requestId: randomUUID() })).toBeNull();

    const interrupted = jobs.get(job.id)!;
    jobs.transition(job.id, interrupted.version, "queued");
    const second = claims.claimNext({ ...request, workerId: "worker-b", requestId: randomUUID() })!;
    expect(second.generation).toBe(first.generation + 1);
    expect(() => claims.reportState(firstReference, "failed")).toThrow(LeaseLostError);
    expect(claims.reportState(leaseReference(second), "working").state).toBe("working");
    expect(jobs.events(job.id).map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  } finally {
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("heartbeats extend only an active worker's lease", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-claim-heartbeat-"));
  const path = join(dir, "factory.sqlite");
  let now = 1_800_000_000_000;
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path, { now: () => now, leaseMs: 5_000 });

  try {
    jobs.create(jobInput);
    const lease = claims.claimNext({
      workerId: "worker-a",
      requestId: randomUUID(),
      providers: ["claude"],
    })!;
    const reference = leaseReference(lease);

    now += 1_000;
    expect(() => claims.heartbeat({ ...reference, workerId: "worker-b" })).toThrow(LeaseLostError);
    const extendedExpiry = claims.heartbeat(reference);
    expect(extendedExpiry).toBe(lease.expiresAt + 1_000);

    now = lease.expiresAt;
    expect(claims.reportState(reference, "working").state).toBe("working");
    now = extendedExpiry;
    expect(claims.recoverExpired()).toBe(1);
    expect(() => claims.reportState(reference, "failed")).toThrow(LeaseLostError);
  } finally {
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expiry sweeps interrupt exactly expired attempts and preserve live leases", () => {
  const dir = mkdtempSync(join(process.cwd(), ".factory-claim-expiry-sweep-"));
  const path = join(dir, "factory.sqlite");
  let now = 1_800_000_000_000;
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path, { now: () => now, leaseMs: 5_000 });

  try {
    jobs.create(jobInput);
    jobs.create(jobInput);
    const request = { workerId: "worker", providers: ["claude" as const] };
    const first = claims.claimNext({ ...request, requestId: randomUUID() })!;
    now += 1;
    const second = claims.claimNext({ ...request, requestId: randomUUID() })!;
    now = first.expiresAt - 1;
    expect(claims.recoverExpired()).toBe(0);
    now = first.expiresAt;
    expect(claims.recoverExpired()).toBe(1);
    expect(jobs.get(first.job.id)?.state).toBe("interrupted");
    expect(jobs.get(second.job.id)?.state).toBe("claimed");
    expect(claims.heartbeat(leaseReference(second))).toBeGreaterThan(now);
    expect(claims.recoverExpired()).toBe(0);
    expect(() => claims.heartbeat(leaseReference(first))).toThrow(LeaseLostError);
  } finally {
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expiry sweeps cap each transaction and continue remaining work in later batches", () => {
  const dir = mkdtempSync(join(process.cwd(), ".factory-claim-expiry-batch-"));
  const path = join(dir, "factory.sqlite");
  let now = 1_800_000_000_000;
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path, { now: () => now, leaseMs: 5_000 });

  try {
    jobs.create(jobInput);
    jobs.create(jobInput);
    const request = { workerId: "worker", providers: ["claude" as const] };
    const first = claims.claimNext({ ...request, requestId: randomUUID() })!;
    const second = claims.claimNext({ ...request, requestId: randomUUID() })!;
    now = first.expiresAt;
    expect(() => claims.recoverExpired(0)).toThrow();
    expect(() => claims.recoverExpired(101)).toThrow();
    expect(claims.recoverExpired(1)).toBe(1);
    expect([jobs.get(first.job.id)?.state, jobs.get(second.job.id)?.state].sort()).toEqual(["claimed", "interrupted"]);
    expect(claims.recoverExpired(1)).toBe(1);
    expect(claims.recoverExpired(1)).toBe(0);
  } finally {
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lease is checked after waiting for the database write lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-claim-lock-"));
  const path = join(dir, "factory.sqlite");
  const signal = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
  const clock = new Int32Array(signal);
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path, { now: () => 100_000 + Atomics.load(clock, 1), leaseMs: 5_000 });

  try {
    jobs.create(jobInput);
    const lease = claims.claimNext({
      workerId: "worker",
      requestId: randomUUID(),
      providers: ["claude"],
    })!;
    const locker = new Worker(new URL("./fixtures/database-lock-worker.ts", import.meta.url), {
      workerData: { path, signal },
    });
    const exited = new Promise<void>((resolve, reject) => {
      locker.once("error", reject);
      locker.once("exit", (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`Worker exited with code ${code}`));
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      locker.once("message", () => resolve());
      locker.once("error", reject);
    });

    expect(() => claims.heartbeat(leaseReference(lease))).toThrow(LeaseLostError);
    expect(claims.recoverExpired()).toBe(1);
    await exited;
  } finally {
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const secretKey = randomBytes(32);
const realValue = "openai_or_cloudflare_real_value_0123456789";

function protectedFixture(provider: "claude" | "codex" | "copilot", options: { certificate?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-claim-protected-"));
  const path = join(dir, "factory.sqlite");
  const authority = join(dir, "proxy");
  mkdirSync(authority);
  if (options.certificate !== false) writeFileSync(join(authority, "ca.pem"), "CERTIFICATE");

  const repositories = new RepositoryStore(path);
  const jobs = new JobStore(path, { secretKey });
  const claims = new ClaimStore(path, { secretKey, authorityDirectory: authority });
  const secrets = new RepositorySecretStore(path, { secretKey });
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);
  const app = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: [provider] }).token);
  settings.update({ version: 1, maxConcurrent: 1, enabledProviders: [provider] });
  jobs.create({ repositoryId: app.id, title: "J", description: "", provider, workerId: null });

  return {
    claims,
    secrets,
    repositoryId: app.id,
    credential,
    close() {
      for (const item of [settings, workers, secrets, claims, jobs]) item.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const cloudflare = { hosts: ["api.cloudflare.com"], inBody: false };

test.each(["claude", "codex", "copilot"] as const)(
  "a %s job gets a stand-in and the certificate, never the value",
  (provider) => {
    const f = protectedFixture(provider);

    try {
      f.secrets.set(f.repositoryId, "CLOUDFLARE_API_TOKEN", realValue, cloudflare);
      const requestId = randomUUID();
      const lease = f.claims.claimForCredential(f.credential, requestId)!;

      expect(lease.environment.CLOUDFLARE_API_TOKEN).not.toBe(realValue);
      expect(lease.environment.CLOUDFLARE_API_TOKEN).toHaveLength(realValue.length);
      expect(lease.secretNames).toEqual(["CLOUDFLARE_API_TOKEN"]);
      expect(lease.proxy).toEqual({ pass: jobPass(secretKey, lease.attemptId), certificate: "CERTIFICATE" });
      expect(lease.withheld).toBeUndefined();
      expect(JSON.stringify(lease)).not.toContain(realValue);
      // A replayed claim gives the same stand-in.
      expect(f.claims.claimForCredential(f.credential, requestId)).toEqual(lease);
    } finally {
      f.close();
    }
  },
);

test("a secret for the job's own model host is withheld", () => {
  const f = protectedFixture("codex");

  try {
    f.secrets.set(f.repositoryId, "APP_AI_KEY", realValue, { hosts: ["api.openai.com"], inBody: false });
    const lease = f.claims.claimForCredential(f.credential, randomUUID())!;

    expect(lease.environment).toEqual({});
    expect(lease.secretNames).toEqual([]);
    expect(lease.withheld).toEqual(["APP_AI_KEY"]);
    expect(lease.proxy).toBeUndefined();
  } finally {
    f.close();
  }
});

test("without a certificate a protected secret is withheld, and others are given as before", () => {
  const f = protectedFixture("claude", { certificate: false });

  try {
    f.secrets.set(f.repositoryId, "CLOUDFLARE_API_TOKEN", realValue, cloudflare);
    f.secrets.set(f.repositoryId, "PLAIN", "plain-value");
    const lease = f.claims.claimForCredential(f.credential, randomUUID())!;

    expect(lease.environment).toEqual({ PLAIN: "plain-value" });
    expect(lease.withheld).toEqual(["CLOUDFLARE_API_TOKEN"]);
    expect(lease.proxy).toBeUndefined();
  } finally {
    f.close();
  }
});
