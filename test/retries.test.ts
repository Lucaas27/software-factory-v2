import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore, RetryLimitError } from "../src/storage/jobs.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

test("retries stop at the attempt limit until the owner chooses to retry anyway", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-retries-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const settings = new SettingsStore(path);
  const workers = new WorkerCredentialStore(path);

  try {
    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const job = jobs.create({
      repositoryId: "r",
      title: "t",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    settings.update({ version: 1, maxConcurrent: 2, enabledProviders: ["claude"], maxAttempts: 2 });

    const fail = () => {
      const lease = claims.claimForCredential(credential, randomUUID())!;
      claims.reportForCredential(credential, { attemptId: lease.attemptId, generation: lease.generation }, "failed");
    };
    const current = () => jobs.get(job.id)!;

    fail();
    expect(jobs.transitionManually(job.id, current().version, "queued").state).toBe("queued");
    fail();
    expect(() => jobs.transitionManually(job.id, current().version, "queued")).toThrow(new RetryLimitError(2, 2));
    expect(current().state).toBe("failed");
    expect(jobs.transitionManually(job.id, current().version, "queued", { retryAnyway: true }).state).toBe("queued");
    // Stopping a queued job is not a retry and is never limited.
    expect(jobs.transitionManually(job.id, current().version, "stopped").state).toBe("stopped");
    expect(() => jobs.transitionManually(job.id, current().version, "queued")).toThrow(RetryLimitError);
  } finally {
    for (const store of [jobs, claims, settings, workers]) {
      store.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
