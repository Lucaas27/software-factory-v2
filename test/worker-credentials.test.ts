import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import {
  EnrollmentRejectedError,
  WorkerAuthenticationError,
  WorkerCredentialStore,
} from "../src/workers/credentials.ts";

test("enrollment is single-use, stores only hashes and produces revocable worker credentials", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-worker-auth-"));
  const path = join(dir, "factory.sqlite");
  let now = 1_800_000_000_000;
  const store = new WorkerCredentialStore(path, () => now);
  const otherConnection = new WorkerCredentialStore(path, () => now);

  try {
    const enrollment = store.issueEnrollment({
      name: "VPS worker",
      providers: ["claude", "codex"],
    });
    expect(store.listPage().workers).toEqual([
      {
        ...enrollment.worker,
        status: "pending",
        enrollmentExpiresAt: enrollment.expiresAt,
      },
    ]);
    const db = new DatabaseSync(path);

    try {
      const row = db.prepare("SELECT token_hash FROM worker_enrollments").get();
      expect(row?.token_hash).not.toBe(enrollment.token);
    } finally {
      db.close();
    }

    now += 1_000;
    const redeemed = store.redeemEnrollment(enrollment.token);
    expect(redeemed.worker).toEqual(enrollment.worker);
    expect(store.listPage().workers[0].status).toBe("active");
    const listed = JSON.stringify(store.listPage());
    expect(listed).not.toContain(enrollment.token);
    expect(listed).not.toContain(redeemed.credential);
    expect(otherConnection.authenticate(redeemed.credential)).toEqual(enrollment.worker);
    expect(() => otherConnection.redeemEnrollment(enrollment.token)).toThrow(EnrollmentRejectedError);

    const inspector = new DatabaseSync(path);

    try {
      const row = inspector.prepare("SELECT credential_hash FROM workers").get();
      expect(row?.credential_hash).not.toBe(redeemed.credential);
    } finally {
      inspector.close();
    }

    expect(store.authenticate("worker_invalid")).toBeNull();
    expect(otherConnection.revoke(enrollment.worker.id)).toBe(true);
    expect(store.listPage().workers[0].status).toBe("revoked");
    expect(store.authenticate(redeemed.credential)).toBeNull();
    expect(store.revoke(enrollment.worker.id)).toBe(false);
  } finally {
    otherConnection.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expired or revoked enrollment cannot issue credentials", () => {
  let now = 1_800_000_000_000;
  const store = new WorkerCredentialStore(":memory:", () => now);

  try {
    const expired = store.issueEnrollment({ name: "worker", providers: ["copilot"] });
    now = expired.expiresAt;
    expect(store.listPage().workers[0].status).toBe("expired");
    expect(() => store.redeemEnrollment(expired.token)).toThrow(EnrollmentRejectedError);

    const revoked = store.issueEnrollment({ name: "worker", providers: ["claude"] });
    expect(store.revoke(revoked.worker.id)).toBe(true);
    expect(() => store.redeemEnrollment(revoked.token)).toThrow(EnrollmentRejectedError);
    expect(() => store.redeemEnrollment("bad-token")).toThrow(EnrollmentRejectedError);
    expect(() => store.issueEnrollment({ name: "worker", providers: ["claude", "claude"] })).toThrow();
  } finally {
    store.close();
  }
});

test("worker listing uses a stable bounded cursor without exposing secrets", () => {
  const store = new WorkerCredentialStore(":memory:");

  try {
    const enrollments = Array.from({ length: 3 }, (_, index) =>
      store.issueEnrollment({ name: `worker ${index}`, providers: ["claude"] }),
    );
    const first = store.listPage({ limit: 2 });
    expect(first.workers).toHaveLength(2);
    expect(first.nextCursor).toBe(first.workers[1].id);
    const second = store.listPage({ limit: 2, cursor: first.nextCursor! });
    expect(second.workers).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect([...first.workers, ...second.workers].map((worker) => worker.id).sort()).toEqual(
      enrollments.map(({ worker }) => worker.id).sort(),
    );
    expect(() => store.listPage({ limit: 101 })).toThrow();
  } finally {
    store.close();
  }
});

test("claim operations derive worker identity and capabilities from revocable credentials", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-authenticated-claims-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);

  try {
    const codex = jobs.create({
      repositoryId: "github:owner/repo",
      title: "Codex job",
      description: "",
      provider: "codex",
      workerId: null,
    }).job;
    const claude = jobs.create({
      repositoryId: "github:owner/repo",
      title: "Claude job",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    const first = workers.issueEnrollment({ name: "Claude worker", providers: ["claude"] });
    const second = workers.issueEnrollment({ name: "Other worker", providers: ["claude"] });
    const firstCredential = workers.redeemEnrollment(first.token).credential;
    const secondCredential = workers.redeemEnrollment(second.token).credential;
    const lease = claims.claimForCredential(firstCredential, randomUUID())!;
    const reference = { attemptId: lease.attemptId, generation: lease.generation };

    expect(lease.job.id).toBe(claude.id);
    expect(jobs.get(codex.id)?.state).toBe("queued");
    expect(() => claims.heartbeatForCredential(secondCredential, reference)).toThrow();
    expect(claims.reportForCredential(firstCredential, reference, "working").state).toBe("working");

    expect(workers.revoke(first.worker.id)).toBe(true);
    expect(() => claims.heartbeatForCredential(firstCredential, reference)).toThrow(WorkerAuthenticationError);
    expect(() => claims.reportForCredential(firstCredential, reference, "failed")).toThrow(WorkerAuthenticationError);
    expect(() => claims.claimForCredential(firstCredential, randomUUID())).toThrow(WorkerAuthenticationError);
    expect(jobs.get(claude.id)?.state).toBe("working");
  } finally {
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("version-three migration preserves existing active attempts", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-worker-migration-"));
  const path = join(dir, "factory.sqlite");

  try {
    const jobs = new JobStore(path);
    const claims = new ClaimStore(path);
    const job = jobs.create({
      repositoryId: "github:owner/repo",
      title: "Existing job",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    const lease = claims.claimNext({
      workerId: "existing-worker",
      requestId: randomUUID(),
      providers: ["claude"],
    })!;
    jobs.close();
    claims.close();

    const db = new DatabaseSync(path);

    try {
      db.exec(`
        DROP TABLE execution_settings;
        DROP TABLE manual_job_requests;
        DROP TABLE repositories;
        DROP TABLE auth_configuration;
        DROP TABLE worker_enrollments;
        DROP TABLE workers;
        PRAGMA user_version = 3;
      `);
    } finally {
      db.close();
    }

    const reopened = new ClaimStore(path);
    const workers = new WorkerCredentialStore(path);

    try {
      const { attemptId, generation, workerId } = lease;
      expect(reopened.reportState({ attemptId, generation, workerId }, "working").id).toBe(job.id);
      expect(workers.issueEnrollment({ name: "new worker", providers: ["claude"] }).worker.id).toBeTruthy();
    } finally {
      workers.close();
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
