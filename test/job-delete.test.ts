import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { JobNotDeletableError, JobNotFoundError, JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const base = {
  repositoryId: "github:owner/repo",
  title: "Job",
  description: "",
  provider: "claude" as const,
  workerId: null,
};

async function withDatabase(run: (path: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-job-delete-"));

  try {
    await run(join(dir, "factory.sqlite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a held job that never ran can be deleted, and its number is not given out again", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);
    const issue = { provider: "github" as const, id: "5", url: "https://github.com/owner/repo/issues/5" };

    try {
      jobs.create({ ...base });
      const held = jobs.create({ ...base, held: true, externalIssue: issue }).job;
      jobs.delete(held.id);

      expect(jobs.get(held.id)).toBeNull();
      expect(jobs.create({ ...base }).job.number).toBe(3);
      // The issue can be imported again.
      expect(jobs.create({ ...base, held: true, externalIssue: issue }).imported).toBe(true);
      expect(() => jobs.delete(held.id)).toThrow(JobNotFoundError);
    } finally {
      jobs.close();
    }
  }));

// Otherwise the jobs that were waiting would start on their own, without the work they expected.
test("jobs that waited for a deleted job stop waiting and are put on hold", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);

    try {
      const first = jobs.create({ ...base, held: true }).job;
      const second = jobs.create({ ...base, dependsOn: [first.id] }).job;
      jobs.delete(first.id);

      expect(jobs.dependencyIds(second.id)).toEqual([]);
      expect(jobs.heldIds([second.id]).has(second.id)).toBe(true);
    } finally {
      jobs.close();
    }
  }));

test("a job that was released or has run cannot be deleted", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);
    const db = new DatabaseSync(path);

    try {
      const queued = jobs.create({ ...base }).job;
      const done = jobs.create({ ...base, held: true }).job;
      db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(done.id);

      expect(() => jobs.delete(queued.id)).toThrow(JobNotDeletableError);
      expect(() => jobs.delete(done.id)).toThrow(JobNotDeletableError);
      expect(jobs.list({ limit: 10 }).jobs).toHaveLength(2);
    } finally {
      db.close();
      jobs.close();
    }
  }));

test("DELETE removes a held job and records it, and refuses any other", () =>
  withDatabase(async (path) => {
    const stores = {
      jobs: new JobStore(path),
      workers: new WorkerCredentialStore(path),
      repositories: new RepositoryStore(path),
      settings: new SettingsStore(path),
      audit: new AuditStore(path),
    };
    const admin = createAdminApi({
      auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
      ...stores,
      isIdempotencyConflict: () => false,
    });
    const remove = (id: string) =>
      admin("deleteJob", new Request(`https://f.example/api/v1/jobs/${id}`, { method: "DELETE" }), { id });

    try {
      const held = stores.jobs.create({ ...base, title: "Old idea", held: true }).job;
      const queued = stores.jobs.create({ ...base }).job;

      expect((await remove(queued.id)).status).toBe(409);
      expect((await remove(held.id)).status).toBe(200);
      expect((await remove(held.id)).status).toBe(404);
      expect(stores.audit.timeline({}).map((item) => item.summary)).toContain("Deleted job #1: Old idea");
    } finally {
      Object.values(stores).forEach((store) => store.close());
    }
  }));
