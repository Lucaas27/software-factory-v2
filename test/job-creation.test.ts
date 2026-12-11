import assert from "node:assert/strict";
import { onTestFinished, test } from "vitest";
import { githubSnapshotInput, type ManualJobInput, manualJobInput } from "../src/jobs/model.ts";
import { JobStore } from "../src/storage/jobs.ts";

const manual = {
  repositoryId: "bitbucket:workspace/repo",
  title: "Manual job",
  description: "A factory-owned job",
  provider: "copilot" as const,
  workerId: null,
};

// Creation as the API does it: manual jobs and GitHub snapshots are validated by different schemas.
function jobsOf(store: JobStore) {
  return {
    create: (input: ManualJobInput) => store.create(manualJobInput.parse(input)).job,
    importGithubSnapshot: (input: Parameters<typeof githubSnapshotInput.parse>[0]) =>
      store.create(githubSnapshotInput.parse(input)),
    get: (id: string) => store.get(id),
    list: (input?: Parameters<JobStore["list"]>[0]) => store.list(input),
  };
}

test("manual jobs and GitHub snapshots have distinct, validated creation paths", () => {
  const store = new JobStore(":memory:");
  onTestFinished(() => store.close());
  const jobs = jobsOf(store);

  const snapshot = {
    ...manual,
    repositoryId: "github:owner/repo",
    externalIssue: {
      provider: "github" as const,
      id: "42",
      url: "https://github.com/owner/repo/issues/42",
    },
  };

  const created = jobs.create(manual);
  const imported = jobs.importGithubSnapshot(snapshot);
  const repeated = jobs.importGithubSnapshot({ ...snapshot, title: "Changed upstream" });

  assert.equal(created.state, "queued");
  assert.deepEqual(jobs.get(created.id), created);
  assert.equal(jobs.get("missing"), null);
  assert.equal(imported.imported, true);
  assert.equal(repeated.imported, false);
  assert.deepEqual(repeated.job, imported.job);
  assert.throws(() => jobs.create(snapshot));
  assert.throws(() => jobs.create({ ...manual, title: " " }));
});

test("job pages cover every record without duplicates and validate cursors", () => {
  const store = new JobStore(":memory:");
  onTestFinished(() => store.close());
  const jobs = jobsOf(store);
  const created = Array.from({ length: 5 }, (_, index) => jobs.create({ ...manual, title: `Job ${index}` }));

  const first = jobs.list({ limit: 2 });
  assert.ok(first.nextCursor);
  const second = jobs.list({ limit: 2, cursor: first.nextCursor });
  assert.ok(second.nextCursor);
  const third = jobs.list({ limit: 2, cursor: second.nextCursor });
  const ids = [...first.jobs, ...second.jobs, ...third.jobs].map((job) => job.id);

  assert.equal(third.nextCursor, null);
  assert.equal(new Set(ids).size, created.length);
  assert.deepEqual(new Set(ids), new Set(created.map((job) => job.id)));
  assert.throws(() => jobs.list({ limit: 101 }));
  assert.throws(() => jobs.list({ cursor: { createdAt: "invalid", id: created[0]!.id } }));
});

test("jobs keep their change type and default to chore, which never causes a release", () => {
  const store = new JobStore(":memory:");
  onTestFinished(() => store.close());
  const jobs = jobsOf(store);

  const defaulted = jobs.create(manual);
  const chosen = jobs.create({ ...manual, title: "Fix it", changeType: "fix" });

  assert.equal(defaulted.changeType, "chore");
  assert.equal(jobs.get(chosen.id)?.changeType, "fix");
  assert.throws(() => jobs.create({ ...manual, changeType: "wizardry" as never }));
});
