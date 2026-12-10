import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";
import {
  ActiveJobAttemptConflictError,
  JobStore,
  JobVersionConflictError,
} from "../src/storage/jobs.ts";
import { InvalidJobTransitionError } from "../src/jobs/model.ts";

test("jobs persist independently of source-control issues and imports are idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-jobs-"));
  const path = join(dir, "jobs.sqlite");

  try {
    const store = new JobStore(path);
    const manual = store.create({
      repositoryId: "bitbucket:workspace/repo",
      title: "Manual job",
      description: "",
      provider: "copilot",
      workerId: null,
    });

    const issue = {
      repositoryId: "github:owner/repo",
      title: "First snapshot",
      description: "Body",
      provider: "claude" as const,
      workerId: null,
      externalIssue: {
        provider: "github" as const,
        id: "issue-1",
        url: "https://github.com/owner/repo/issues/1",
      },
    };

    const first = store.create(issue);
    const anotherConnection = new JobStore(path);
    const second = anotherConnection.create({ ...issue, title: "Changed upstream" });

    assert.equal(first.imported, true);
    assert.equal(second.imported, false);
    assert.deepEqual(second.job, first.job);
    assert.equal(store.list().jobs.length, 2);
    assert.throws(() => store.create({ ...issue, title: "" }));

    const claimed = store.transition(manual.job.id, manual.job.version, "claimed");
    assert.equal(claimed.version, 2);

    assert.throws(
      () => anotherConnection.transition(manual.job.id, manual.job.version, "claimed"),
      /version conflict/,
    );
    assert.throws(() => store.transition(manual.job.id, claimed.version, "done"), /Invalid job transition/);
    assert.deepEqual(
      store.events(manual.job.id, 1).map(({ sequence, data }) => ({ sequence, data })),
      [{ sequence: 2, data: { from: "queued", to: "claimed" } }],
    );

    anotherConnection.close();
    store.close();

    const reopened = new JobStore(path);
    assert.deepEqual(reopened.get(manual.job.id), claimed);
    assert.equal(reopened.get(first.job.id)?.title, "First snapshot");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed event write rolls back the job transition", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-rollback-"));
  const path = join(dir, "jobs.sqlite");
  const store = new JobStore(path);

  try {
    const job = store.create({
      repositoryId: "github:owner/repo",
      title: "Transactional job",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    const db = new DatabaseSync(path);

    try {
      db.exec(`
        CREATE TRIGGER reject_state_event BEFORE INSERT ON job_events
        WHEN NEW.sequence > 1
        BEGIN
          SELECT RAISE(ABORT, 'event write rejected');
        END;
      `);
    } finally {
      db.close();
    }

    assert.throws(() => store.transition(job.id, job.version, "claimed"), /event write rejected/);
    assert.throws(() => store.transitionManually(job.id, job.version, "stopped"), /event write rejected/);
    assert.deepEqual(store.get(job.id), job);
    assert.equal(store.events(job.id).length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manual job transitions are owner-scoped, versioned and refuse active attempts", () => {
  const dir = mkdtempSync(join(process.cwd(), ".manual-transition-test-"));
  const path = join(dir, "jobs.sqlite");
  const store = new JobStore(path);

  try {
    const makeJob = (title: string) => store.create({
      repositoryId: "github:owner/repo",
      title,
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    const queued = makeJob("queued");

    assert.equal(store.latestAttempt(queued.id), null);
    const stopped = store.transitionManually(queued.id, queued.version, "stopped");
    assert.equal(stopped.state, "stopped");
    assert.equal(store.transitionManually(stopped.id, stopped.version, "queued").state, "queued");
    assert.throws(
      () => store.transitionManually(queued.id, queued.version, "stopped"),
      JobVersionConflictError,
    );
    assert.throws(
      () => store.transitionManually(queued.id, 3, "done"),
      InvalidJobTransitionError,
    );

    const ready = makeJob("ready");
    store.transition(ready.id, ready.version, "claimed");
    store.transition(ready.id, 2, "working");
    store.transition(ready.id, 3, "verifying");
    const readyJob = store.transition(ready.id, 4, "ready");
    assert.equal(store.transitionManually(ready.id, readyJob.version, "done").state, "done");

    const stoppable = makeJob("ready to stopped");
    store.transition(stoppable.id, stoppable.version, "claimed");
    store.transition(stoppable.id, 2, "working");
    store.transition(stoppable.id, 3, "verifying");
    const stoppableReady = store.transition(stoppable.id, 4, "ready");
    assert.equal(store.transitionManually(stoppable.id, stoppableReady.version, "stopped").state, "stopped");

    const failed = makeJob("failed");
    store.transition(failed.id, failed.version, "claimed");
    const failedJob = store.transition(failed.id, 2, "failed");
    assert.equal(store.transitionManually(failed.id, failedJob.version, "queued").state, "queued");

    const interrupted = makeJob("interrupted");
    store.transition(interrupted.id, interrupted.version, "claimed");
    const interruptedJob = store.transition(interrupted.id, 2, "interrupted");
    assert.equal(store.transitionManually(interrupted.id, interruptedJob.version, "queued").state, "queued");

    const active = makeJob("active attempt");
    const db = new DatabaseSync(path);
    try {
      db.prepare(`
        INSERT INTO job_attempts (
          id, job_id, generation, worker_id, request_id, state, lease_expires_at, created_at, updated_at
        ) VALUES ('attempt-id', ?, 1, 'worker-id', 'request-id', 'working', 9999999999999, 1, 1)
      `).run(active.id);
    } finally {
      db.close();
    }

    assert.throws(
      () => store.transitionManually(active.id, active.version, "stopped"),
      ActiveJobAttemptConflictError,
    );
    assert.deepEqual(store.latestAttempt(active.id), { workerId: "worker-id", generation: 1 });
    assert.equal(store.events(active.id).length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
