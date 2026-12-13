import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { AuditStore } from "../src/storage/audit.ts";
import { ClaimStore, LeaseLostError } from "../src/storage/claims.ts";
import { ActiveJobAttemptConflictError, JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

test.each(["claimed", "working", "waiting", "verifying"] as const)(
  "the owner stops a %s job: its place is free at once and the worker loses the lease",
  (state) => {
    const dir = mkdtempSync(join(tmpdir(), "factory-stop-"));
    const path = join(dir, "factory.sqlite");
    const repositories = new RepositoryStore(path);
    const settings = new SettingsStore(path);
    const jobs = new JobStore(path);
    const claims = new ClaimStore(path);
    const workers = new WorkerCredentialStore(path);
    const audit = new AuditStore(path);

    try {
      const repository = repositories.create({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
      settings.update({ version: settings.get().version, maxConcurrent: 1, enabledProviders: ["claude"] });
      const { credential } = workers.redeemEnrollment(
        workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
      );
      const create = (title: string) =>
        jobs.create({ repositoryId: repository.id, title, description: "", provider: "claude", workerId: null }).job;
      const first = create("First");
      const second = create("Second");
      const lease = claims.claimForCredential(credential, randomUUID())!;
      const reference = { attemptId: lease.attemptId, generation: lease.generation };

      if (state !== "claimed") {
        claims.reportForCredential(credential, reference, "working");
      }
      if (state === "waiting") {
        claims.reportForCredential(credential, reference, "waiting", undefined, {}, "Which colour?");
      }
      if (state === "verifying") {
        claims.reportForCredential(credential, reference, "verifying");
      }
      expect(claims.claimForCredential(credential, randomUUID())).toBeNull();

      const current = jobs.get(first.id)!;
      expect(() => jobs.transitionManually(first.id, current.version, "done")).toThrow(ActiveJobAttemptConflictError);
      expect(jobs.transitionManually(first.id, current.version, "stopped").state).toBe("stopped");

      expect(() => claims.heartbeatForCredential(credential, reference)).toThrow(LeaseLostError);
      expect(() => claims.reportForCredential(credential, reference, "failed")).toThrow(LeaseLostError);
      expect(jobs.get(first.id)!.state).toBe("stopped");
      expect(claims.claimForCredential(credential, randomUUID())!.job.id).toBe(second.id);
      expect(audit.timeline({ limit: 20 }).map((entry) => `${entry.actor}: ${entry.summary}`)).toContain(
        "you: Stopped: First",
      );
      const stopped = jobs.get(first.id)!;
      expect(jobs.transitionManually(first.id, stopped.version, "queued").state).toBe("queued");
    } finally {
      for (const store of [repositories, settings, jobs, claims, workers, audit]) {
        store.close();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
