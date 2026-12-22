import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { githubReleases } from "../src/releases/github.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { startClaimMaintenance } from "../src/server/claim-maintenance.ts";
import { markMergedDependencies } from "../src/server/merge-watch.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

async function withFactory(run: (factory: ReturnType<typeof open>) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-merge-gate-"));
  const factory = open(join(dir, "factory.sqlite"));

  try {
    await run(factory);
  } finally {
    factory.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function open(path: string) {
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const repositories = new RepositoryStore(path);
  const workers = new WorkerCredentialStore(path);
  const db = openDatabase(path);
  const github = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  // A row from when Bitbucket was supported. It can no longer be made any other way.
  const bitbucketId = "11111111-1111-4111-8111-111111111111";
  db.prepare(
    "INSERT INTO repositories (id, provider, owner, name, default_branch, created_at) VALUES (?, 'bitbucket', 'acme', 'app', 'main', ?)",
  ).run(bitbucketId, new Date(0).toISOString());
  const { worker } = workers.issueEnrollment({ name: "w", providers: ["claude"] });
  let request = 0;

  /** A finished job, delivered as given, and a queued job that depends on it. */
  const pair = (status: string | null, number: number | null, repositoryId = github.id) => {
    const base = { repositoryId, description: "", provider: "claude" as const, workerId: null };
    const first = jobs.create({ ...base, title: "First" }).job;
    const second = jobs.create({ ...base, title: "Second", dependsOn: [first.id] }).job;
    db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(first.id);

    if (status) {
      db.prepare(`INSERT INTO job_deliveries (job_id, generation, status, branch, pull_request_number, detail, created_at)
        VALUES (?, 1, ?, 'b', ?, 'd', 0)`).run(first.id, status, number);
    }

    return { first, second };
  };
  const claimedId = () => {
    request += 1;
    return (
      claims.claimNext({
        workerId: worker.id,
        providers: ["claude"],
        requestId: `00000000-0000-4000-8000-${String(request).padStart(12, "0")}`,
      })?.job.id ?? null
    );
  };

  return {
    jobs,
    pair,
    claimedId,
    path,
    close: () => {
      db.close();
      workers.close();
      repositories.close();
      claims.close();
      jobs.close();
    },
    bitbucketId,
  };
}

test.each(["pull_request_open", "not_merged"])(
  "a job waits while the job it depends on is done but its pull request is %s",
  (status) =>
    withFactory(({ jobs, pair, claimedId }) => {
      const { first, second } = pair(status, 7);

      expect(jobs.waitsFor([second.id]).get(second.id)).toEqual([
        { id: first.id, number: 1, title: "First", state: "done", unmergedPullRequest: 7 },
      ]);
      expect(claimedId()).toBeNull();
    }),
);

test.each([
  ["merged", 7],
  ["no_changes", null],
  [null, null],
] as const)("a finished job delivered as %s holds nothing back", (status, number) =>
  withFactory(({ jobs, pair, claimedId }) => {
    const { second } = pair(status, number);

    expect(jobs.waitsFor([second.id]).size).toBe(0);
    expect(claimedId()).toBe(second.id);
  }),
);

// The factory cannot ask Bitbucket whether a pull request was merged, so waiting would never end.
test("a pull request of an old Bitbucket repository holds nothing back", () =>
  withFactory(({ pair, claimedId, bitbucketId }) => {
    const { second } = pair("pull_request_open", 7, bitbucketId);

    expect(claimedId()).toBe(second.id);
  }));

test("once GitHub says the pull request is merged, the waiting job can be claimed", () =>
  withFactory(async ({ jobs, pair, claimedId }) => {
    const open = pair("pull_request_open", 7);
    const closed = pair("pull_request_open", 8);
    const broken = pair("pull_request_open", 9);
    const asked: string[] = [];

    await markMergedDependencies(jobs, {
      pullState: async (owner, name, number) => {
        asked.push(`${owner}/${name}#${number}`);

        if (number === 9) {
          throw new Error("GitHub is down");
        }

        return number === 7 ? "merged" : "open";
      },
    });

    expect(asked.sort()).toEqual(["acme/app#7", "acme/app#8", "acme/app#9"]);
    expect(jobs.waitsFor([open.second.id, closed.second.id, broken.second.id]).size).toBe(2);
    expect(claimedId()).toBe(open.second.id);
    expect(
      jobs
        .unmergedDependencies()
        .map((item) => item.number)
        .sort(),
    ).toEqual([8, 9]);
  }));

test("GitHub is not asked about pull requests nothing is waiting for", () =>
  withFactory(({ jobs, pair }) => {
    const { second } = pair("pull_request_open", 7);

    jobs.setDependencies(second.id, []);

    expect(jobs.unmergedDependencies()).toEqual([]);
  }));

test("the server's housekeeping notices a merge on its own", () =>
  withFactory(async ({ jobs, pair, path }) => {
    const { second } = pair("pull_request_open", 7);
    const maintenance = startClaimMaintenance(path, () => ({ pullState: async () => "merged" as const }));

    try {
      await vi.waitFor(() => expect(jobs.waitsFor([second.id]).size).toBe(0));
    } finally {
      maintenance.stop();
    }
  }));

test("a pull request closed without merging is pointed out, until it is reopened", () =>
  withFactory(async ({ jobs, pair, claimedId }) => {
    const { first, second } = pair("pull_request_open", 7);
    const waiting = { id: first.id, number: 1, title: "First", state: "done", unmergedPullRequest: 7 };

    await markMergedDependencies(jobs, { pullState: async () => "closed" });
    expect(jobs.waitsFor([second.id]).get(second.id)).toEqual([{ ...waiting, pullRequestClosed: true }]);
    expect(claimedId()).toBeNull();

    await markMergedDependencies(jobs, { pullState: async () => "open" });
    expect(jobs.waitsFor([second.id]).get(second.id)).toEqual([waiting]);
  }));

test("dropping one dependency lets the job start and keeps the others", () =>
  withFactory(({ jobs, pair, claimedId }) => {
    const stuck = pair("pull_request_open", 7);
    const kept = pair("merged", 8);
    jobs.setDependencies(stuck.second.id, [stuck.first.id, kept.first.id]);
    jobs.setDependencies(kept.second.id, [stuck.first.id]);

    jobs.dropDependency(stuck.second.id, stuck.first.id);

    expect(jobs.dependencyIds(stuck.second.id)).toEqual([kept.first.id]);
    expect(claimedId()).toBe(stuck.second.id);
  }));

test.each([
  [{ merged: true, state: "closed" }, 200, "merged"],
  [{ merged: false, state: "closed" }, 200, "closed"],
  [{ merged: false, state: "open" }, 200, "open"],
  // Not found can mean the token lost access, so it is not reported as closed.
  [{ message: "Not Found" }, 404, "open"],
])("GitHub's answer %o (%i) reads as %s", async (body, status, expected) => {
  const github = githubReleases({ token: "token", fetcher: async () => Response.json(body, { status }) });

  expect(await github.pullState("acme", "app", 7)).toBe(expected);
});

test("the API removes one dependency of a queued job", () =>
  withFactory(async ({ jobs, pair, path }) => {
    const { first, second } = pair("pull_request_open", 7);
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
    const drop = () =>
      admin("dropJobDependency", new Request("https://f.example/api/v1/jobs/x/dependencies/y", { method: "DELETE" }), {
        id: second.id,
        dependencyId: first.id,
      });

    try {
      expect((await drop()).status).toBe(204);
      expect(jobs.dependencyIds(second.id)).toEqual([]);
      expect((await drop()).status).toBe(404);
    } finally {
      stores.workers.close();
      stores.repositories.close();
      stores.settings.close();
    }
  }));

test("the merged pull request's branch is deleted, and failing to delete it changes nothing", () =>
  withFactory(async ({ jobs, pair }) => {
    const { second } = pair("pull_request_open", 7);
    const deleted: string[] = [];

    await markMergedDependencies(jobs, {
      pullState: async () => "merged",
      deleteMergedBranch: async (owner, name, number) => {
        deleted.push(`${owner}/${name}#${number}`);
        throw new Error("no permission");
      },
    });

    expect(deleted).toEqual(["acme/app#7"]);
    expect(jobs.waitsFor([second.id]).size).toBe(0);
  }));
