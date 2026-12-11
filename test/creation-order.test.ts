import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ClaimStore } from "../src/storage/claims.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

// Jobs made in the same millisecond must keep the order they were made in, not the order of their random IDs.
const base = { repositoryId: "github:owner/repo", description: "", provider: "claude" as const, workerId: null };
const titles = ["1", "2", "3", "4", "5", "6", "7", "8"];
let directory = "";
let path = "";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  directory = mkdtempSync(join(tmpdir(), "factory-order-"));
  path = join(directory, "factory.sqlite");
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

test("what a job waits for and a goal's jobs are listed in creation order", () => {
  const jobs = new JobStore(path);
  const goals = new GoalStore(path);

  try {
    const made = titles.map((title) => jobs.create({ ...base, title }).job);
    const last = jobs.create({ ...base, title: "last", dependsOn: made.map((job) => job.id) }).job;

    expect(
      jobs
        .waitsFor([last.id])
        .get(last.id)
        ?.map((job) => job.title),
    ).toEqual(titles);

    const goalId = randomUUID();
    const db = new DatabaseSync(path);

    try {
      db.prepare("UPDATE jobs SET goal_id = ? WHERE id <> ?").run(goalId, last.id);
    } finally {
      db.close();
    }

    expect(goals.jobsOf(goalId).map((job) => job.title)).toEqual(titles);
  } finally {
    goals.close();
    jobs.close();
  }
});

test("a worker claims jobs in creation order", () => {
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);

  try {
    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "worker", providers: ["claude"] }).token,
    );
    const made = titles.map((title) => jobs.create({ ...base, title }).job);
    const claimed: string[] = [];

    for (const _ of made) {
      const lease = claims.claimForCredential(credential, randomUUID(), ["claude"]);

      claimed.push(lease!.job.title);

      const db = new DatabaseSync(path);

      try {
        // Finish the attempt too, so it no longer counts toward the concurrency limit.
        db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(lease!.job.id);
        db.prepare("UPDATE job_attempts SET state = 'failed' WHERE job_id = ?").run(lease!.job.id);
      } finally {
        db.close();
      }
    }

    expect(claimed).toEqual(titles);
  } finally {
    claims.close();
    workers.close();
    jobs.close();
  }
});
