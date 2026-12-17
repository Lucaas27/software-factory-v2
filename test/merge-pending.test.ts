import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { MergeStep } from "../src/delivery/providers.ts";
import { reviewReasons } from "../src/jobs/review.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { startClaimMaintenance } from "../src/server/claim-maintenance.ts";
import { mergePendingPullRequests } from "../src/server/merge-pending.ts";
import { markMergedDependencies } from "../src/server/merge-watch.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const sha = "c".repeat(40);
const minutes = (count: number) => count * 60_000;

function open(mode: "auto_merge" | "open_pr" = "auto_merge") {
  const dir = mkdtempSync(join(tmpdir(), "factory-merge-pending-"));
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const audit = new AuditStore(path);
  const repository = repositories.create({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  settings.update({
    version: settings.get().version,
    maxConcurrent: 2,
    enabledProviders: ["claude"],
    deliveryMode: mode,
  });
  const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: ["claude"] }).token);

  /** A job whose worker opened pull request 9 and asked for it to be merged once green. */
  const deliver = (title = "Add login") => {
    const job = jobs.create({
      repositoryId: repository.id,
      title,
      description: "",
      provider: "claude",
      workerId: null,
      changeType: "feat",
    }).job;
    const lease = claims.claimForCredential(credential, randomUUID())!;
    const reference = { attemptId: lease.attemptId, generation: lease.generation };
    claims.reportForCredential(credential, reference, "working");
    claims.reportForCredential(credential, reference, "verifying");
    claims.reportForCredential(credential, reference, "ready", {
      status: "pull_request_open",
      branch: "feat/x",
      headSha: sha,
      pullRequestUrl: "https://github.com/acme/app/pull/9",
      pullRequestNumber: 9,
      detail: "Waiting.",
      mergeWhenGreen: true,
    });

    return job.id;
  };
  const latest = (id: string) => jobs.deliveries(id).at(-1)!;

  return {
    path,
    jobs,
    claims,
    credential,
    audit,
    deliver,
    latest,
    state: (id: string) => jobs.get(id)!.state,
    close() {
      for (const store of [repositories, settings, jobs, claims, workers, audit]) {
        store.close();
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function merger(...steps: (MergeStep | Error)[]) {
  return {
    tryMerge: vi.fn(async (..._args: unknown[]): Promise<MergeStep> => {
      const step = steps.length > 1 ? steps.shift()! : steps[0]!;
      if (step instanceof Error) throw step;
      return step;
    }),
    deleteMergedBranch: vi.fn(async () => undefined),
  };
}

async function withFactory(
  run: (factory: ReturnType<typeof open>) => void | Promise<void>,
  mode: "auto_merge" | "open_pr" = "auto_merge",
) {
  const factory = open(mode);
  try {
    await run(factory);
  } finally {
    factory.close();
  }
}

test("a job asking for a merge finishes into Review and holds no job place", () =>
  withFactory(({ deliver, latest, state, jobs }) => {
    const id = deliver();

    expect(state(id)).toBe("ready");
    expect(latest(id).mergeWhenGreen).toBe(true);
    expect(jobs.pendingMerges()).toEqual([
      expect.objectContaining({ jobId: id, owner: "acme", name: "app", number: 9, headSha: sha }),
    ]);
  }));

test("the server only merges by itself in auto_merge mode", () =>
  withFactory(({ deliver, latest, jobs }) => {
    const id = deliver();

    expect(latest(id).mergeWhenGreen).toBeUndefined();
    expect(jobs.pendingMerges()).toEqual([]);
  }, "open_pr"));

test("once the checks pass the pull request is merged, its branch deleted and the job done", () =>
  withFactory(async ({ deliver, latest, state, jobs, audit }) => {
    const id = deliver();
    const github = merger({ merged: true });

    await mergePendingPullRequests(jobs, github);

    expect(github.tryMerge).toHaveBeenCalledWith(
      "acme",
      "app",
      { number: 9, headSha: sha, title: "feat: Add login" },
      expect.any(Function),
    );
    expect(github.deleteMergedBranch).toHaveBeenCalledWith("acme", "app", 9);
    expect(state(id)).toBe("done");
    expect(latest(id)).toMatchObject({ status: "merged", detail: "Checks passed and the pull request was merged." });
    expect(latest(id).mergeWhenGreen).toBeUndefined();
    expect(jobs.pendingMerges()).toEqual([]);
    const summaries = audit.timeline({ limit: 50 }).map((entry) => `${entry.actor}: ${entry.summary}`);
    expect(summaries).toContain("worker: Done, its pull request was merged: Add login");
  }));

test("while checks run it is left alone, and after an hour it stays in Review with the reason", () =>
  withFactory(async ({ deliver, latest, state, jobs }) => {
    const id = deliver();
    const github = merger({ waiting: "Checks were still running" });
    const start = Date.now();

    await mergePendingPullRequests(jobs, github, { now: () => start + minutes(59) });
    expect(latest(id).mergeWhenGreen).toBe(true);

    await mergePendingPullRequests(jobs, github, { now: () => start + minutes(61) });
    expect(state(id)).toBe("ready");
    expect(latest(id)).toMatchObject({
      status: "not_merged",
      detail: "Pull request opened, not merged: Checks were still running when the factory stopped waiting.",
    });
    expect(jobs.pendingMerges()).toEqual([]);
  }));

test("a failed check keeps the job in Review with the reason", () =>
  withFactory(async ({ deliver, latest, state, jobs }) => {
    const id = deliver();

    await mergePendingPullRequests(jobs, merger({ merged: false, reason: "A check failed, so no." }));

    expect(state(id)).toBe("ready");
    expect(latest(id)).toMatchObject({
      status: "not_merged",
      detail: "Pull request opened, not merged: A check failed, so no.",
    });
  }));

test("a GitHub error is tried again until the deadline", () =>
  withFactory(async ({ deliver, latest, jobs }) => {
    const id = deliver();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const github = merger(new Error("socket hang up"));
    const start = Date.now();

    await mergePendingPullRequests(jobs, github, { now: () => start });
    expect(latest(id).mergeWhenGreen).toBe(true);

    await mergePendingPullRequests(jobs, github, { now: () => start + minutes(61) });
    expect(latest(id)).toMatchObject({ status: "not_merged" });
    expect(latest(id).detail).toContain("an unexpected error");
    error.mockRestore();
  }));

test("a branch that stays unstable is given up on after a few looks", () =>
  withFactory(async ({ deliver, latest, jobs }) => {
    const id = deliver();
    const github = merger({ waiting: "GitHub was still updating the branch's status", unstable: true });
    const unstable = new Map<string, number>();

    for (let round = 0; round < 8; round++) {
      await mergePendingPullRequests(jobs, github, { unstable });
    }

    expect(latest(id)).toMatchObject({ status: "not_merged" });
    expect(latest(id).detail).toContain("(unstable)");
    expect(github.tryMerge.mock.calls.length).toBe(6);
  }));

test("sending the job back cancels the merge, also while GitHub is being asked", () =>
  withFactory(async ({ deliver, latest, state, jobs }) => {
    const id = deliver();
    let wanted: boolean | undefined;
    const github = {
      tryMerge: vi.fn(
        async (_owner: string, _name: string, _pull: unknown, stillWanted: () => boolean): Promise<MergeStep> => {
          jobs.sendBack(id, jobs.get(id)!.version, "Not like that");
          wanted = stillWanted();
          return { waiting: "Sent back" };
        },
      ),
      deleteMergedBranch: vi.fn(async () => undefined),
    };

    await mergePendingPullRequests(jobs, github);

    expect(wanted).toBe(false);
    expect(state(id)).toBe("queued");
    expect(latest(id).mergeWhenGreen).toBeUndefined();
    expect(latest(id).status).toBe("pull_request_open");
    expect(jobs.pendingMerges()).toEqual([]);
  }));

test("stopping or archiving the job cancels the merge", () =>
  withFactory(({ deliver, jobs }) => {
    const stopped = deliver("One");
    jobs.transition(stopped, jobs.get(stopped)!.version, "stopped");
    const archived = deliver("Two");
    jobs.transition(archived, jobs.get(archived)!.version, "done");
    jobs.setArchived(archived, true);

    expect(jobs.pendingMerges()).toEqual([]);
  }));

test("marking the job done keeps the merge", () =>
  withFactory(async ({ deliver, latest, state, jobs }) => {
    const id = deliver();
    jobs.transition(id, jobs.get(id)!.version, "done");

    await mergePendingPullRequests(jobs, merger({ merged: true }));

    expect(state(id)).toBe("done");
    expect(latest(id).status).toBe("merged");
  }));

test("a waiting pull request a person merged first is noticed, and the job is done", () =>
  withFactory(async ({ deliver, latest, state, jobs }) => {
    const id = deliver();

    await markMergedDependencies(jobs, { pullState: async () => "merged" }, { everything: true });

    expect(state(id)).toBe("done");
    expect(latest(id)).toMatchObject({ status: "merged", detail: "Pull request merged." });
  }));

test("without a token the wait ends at the deadline", () =>
  withFactory(async ({ deliver, latest, jobs }) => {
    const id = deliver();

    await mergePendingPullRequests(jobs, null, { now: () => Date.now() + minutes(61) });

    expect(latest(id)).toMatchObject({ status: "not_merged" });
    expect(latest(id).detail).toContain("no GitHub token");
  }));

test("the server looks at waiting pull requests every 15 seconds", async () => {
  vi.useFakeTimers();
  const factory = open();
  const github = merger({ merged: true });
  let maintenance: ReturnType<typeof startClaimMaintenance> | undefined;

  try {
    const id = factory.deliver();
    maintenance = startClaimMaintenance(factory.path, () => ({ pullState: async () => "open", ...github }));
    await vi.advanceTimersByTimeAsync(15_000);

    expect(factory.state(id)).toBe("done");
  } finally {
    maintenance?.stop();
    factory.close();
    vi.useRealTimers();
  }
});

test("Review says the pull request merges by itself", () => {
  const reasons = reviewReasons({
    delivery: { status: "pull_request_open", detail: "d", mergeWhenGreen: true },
    unsure: null,
    questionsAsked: 0,
    proofs: 1,
    sentBack: 0,
  });

  expect(reasons).toEqual([
    expect.objectContaining({ kind: "merge_pending", tone: "info", title: "Waiting for checks" }),
  ]);
});

test("a database from before the change gains the deadline and its cancelling rule", () =>
  withFactory(({ path }) => {
    const db = openDatabase(path);
    try {
      expect(
        db.prepare("SELECT 1 FROM pragma_table_info('job_deliveries') WHERE name = 'merge_until'").get(),
      ).toBeTruthy();
      expect(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'cancel_pending_merge%'").get(),
      ).toBeTruthy();
    } finally {
      db.close();
    }
  }));

test("the board is told which jobs merge by themselves", () =>
  withFactory(async ({ deliver, jobs, path }) => {
    const id = deliver();
    const stores = {
      workers: new WorkerCredentialStore(path),
      repositories: new RepositoryStore(path),
      settings: new SettingsStore(path),
    };
    const admin = createAdminApi({
      auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
      jobs,
      ...stores,
      isIdempotencyConflict: () => false,
    });

    try {
      const listed = await (await admin("listJobs", new Request("https://f.example/api/v1/jobs"), {})).json();
      expect(listed.jobs[0]).toMatchObject({ id, mergePending: true });
      const one = await (await admin("getJob", new Request(`https://f.example/api/v1/jobs/${id}`), { id })).json();
      expect(one.job.mergePending).toBe(true);
      jobs.giveUpMerge(id, 1, "no");
      const after = await (await admin("listJobs", new Request("https://f.example/api/v1/jobs"), {})).json();
      expect(after.jobs[0].mergePending).toBeUndefined();
    } finally {
      for (const store of Object.values(stores)) {
        store.close();
      }
    }
  }));

test("what the server did with a merge is told to whoever listens", () =>
  withFactory(async ({ deliver, jobs }) => {
    const merged = deliver("One");
    const refused = deliver("Two");
    const outcomes: [string, boolean, string | undefined][] = [];
    const github = merger({ merged: false, reason: "A check failed." }, { merged: true });
    // Oldest deadline first: "One" is looked at before "Two".
    await mergePendingPullRequests(jobs, github, {
      onOutcome: (item, outcome) => outcomes.push([item.jobId, outcome.merged, outcome.reason]),
    });

    expect(outcomes).toEqual([
      [merged, false, "A check failed."],
      [refused, true, undefined],
    ]);
  }));

test("the server records a given-up merge in the log", async () => {
  vi.useFakeTimers();
  const factory = open();
  const lines = vi.spyOn(console, "log").mockImplementation(() => {});
  let maintenance: ReturnType<typeof startClaimMaintenance> | undefined;

  try {
    const id = factory.deliver();
    maintenance = startClaimMaintenance(factory.path, () => ({
      pullState: async () => "open",
      ...merger({ merged: false, reason: "A check failed." }),
    }));
    await vi.advanceTimersByTimeAsync(15_000);

    expect(factory.audit.timeline({ limit: 20 })).toContainEqual(
      expect.objectContaining({
        actor: "factory",
        action: "delivery.merge_gave_up",
        summary: "Did not merge pull request #9 by itself: A check failed.",
        jobId: id,
      }),
    );
    expect(lines.mock.calls.flat().join("\n")).toContain("[delivery] did not merge pull request #9 of acme/app");
  } finally {
    maintenance?.stop();
    factory.close();
    lines.mockRestore();
    vi.useRealTimers();
  }
});

function approval(factory: ReturnType<typeof open>) {
  const repositories = new RepositoryStore(factory.path);
  const settings = new SettingsStore(factory.path);
  const workers = new WorkerCredentialStore(factory.path);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs: factory.jobs,
    repositories,
    workers,
    settings,
    isIdempotencyConflict: () => false,
  });

  return {
    approve: (id: string, version = factory.jobs.get(id)!.version) =>
      admin(
        "approveJob",
        new Request("https://f.example/x", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version }),
        }),
        { id },
      ),
    async mergeable(id: string): Promise<boolean> {
      const response = await admin("getJobReview", new Request("https://f.example/x"), { id });

      return ((await response.json()) as { review: { mergeable: boolean } }).review.mergeable;
    },
    close() {
      repositories.close();
      settings.close();
      workers.close();
    },
  };
}

test("approving a job asks for its pull request to be merged, whatever the delivery mode", () =>
  withFactory(async (factory) => {
    const { deliver, latest, state, jobs } = factory;
    const id = deliver();
    const owner = approval(factory);
    const before = jobs.get(id)!.version;
    expect(await owner.mergeable(id)).toBe(true);

    expect((await owner.approve(id, before + 3)).status).toBe(409);
    expect((await owner.approve(id)).status).toBe(200);

    expect(state(id)).toBe("ready");
    expect(jobs.get(id)!.version).toBe(before + 1);
    expect(latest(id)).toMatchObject({ mergeWhenGreen: true, status: "pull_request_open" });
    // Already waiting: there is nothing left to approve.
    expect(await owner.mergeable(id)).toBe(false);
    expect(jobs.pendingMerges()).toEqual([expect.objectContaining({ jobId: id, approved: true })]);

    await mergePendingPullRequests(jobs, merger({ merged: true }));
    expect(state(id)).toBe("done");
    owner.close();
  }, "open_pr"));

test("a pull request the factory gave up on can be approved again, and a merged or missing one cannot", () =>
  withFactory(async (factory) => {
    const { deliver, latest, jobs } = factory;
    const id = deliver();
    const owner = approval(factory);
    await mergePendingPullRequests(jobs, merger({ merged: false, reason: "A check failed." }));
    expect(latest(id)).toMatchObject({ status: "not_merged" });
    expect(await owner.mergeable(id)).toBe(true);

    expect((await owner.approve(id)).status).toBe(200);
    await mergePendingPullRequests(jobs, merger({ merged: true }));

    expect((await owner.approve(id)).status).toBe(409);
    expect(await owner.mergeable(id)).toBe(false);
    owner.close();
  }));

test("an approved pull request with no checks at all is merged once they have had time to appear", () =>
  withFactory(async (factory) => {
    const { deliver, jobs } = factory;
    const id = deliver();
    const owner = approval(factory);
    expect((await owner.approve(id)).status).toBe(200);
    const github = merger({ waiting: "No checks have reported yet" });

    await mergePendingPullRequests(jobs, github);
    expect(github.tryMerge.mock.calls[0]![2]).not.toHaveProperty("allowNoChecks");
    await mergePendingPullRequests(jobs, github, { now: () => Date.now() + minutes(6) });
    expect(github.tryMerge.mock.calls[1]![2]).toMatchObject({ allowNoChecks: true });
    owner.close();
  }, "open_pr"));

test("a merge that is given up on shows without a reload, and brings back a job already marked done", () =>
  withFactory(async ({ deliver, latest, state, jobs }) => {
    const waiting = deliver("One");
    const done = deliver("Two");
    jobs.transition(done, jobs.get(done)!.version, "done");
    const before = jobs.get(waiting)!.version;

    await mergePendingPullRequests(jobs, merger({ merged: false, reason: "A check failed." }));

    expect(jobs.get(waiting)!.version).toBe(before + 1);
    // Done with its pull request open would have no way forward.
    expect(state(done)).toBe("ready");
    expect(latest(done)).toMatchObject({ status: "not_merged" });
    expect(jobs.mergeable(done)).toBe(true);
  }));

test("a merge the owner wanted despite the checks says so to GitHub's side, and any other does not", () =>
  withFactory(async ({ deliver, jobs }) => {
    const id = deliver();
    const github = merger({ waiting: "Checks were still running" });
    await mergePendingPullRequests(jobs, github);
    expect(github.tryMerge.mock.calls[0]![2]).not.toHaveProperty("allowedFailures");
    jobs.giveUpMerge(id, jobs.latestAttempt(id)!.generation, "A check failed.");
    jobs.approveMerge(id, jobs.get(id)!.version, { by: "lead", unchecked: ["e2e"] });
    await mergePendingPullRequests(jobs, github);
    expect(github.tryMerge.mock.calls[1]![2]).toMatchObject({ allowedFailures: ["e2e"], allowNoChecks: true });
  }));
