import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { startClaimMaintenance } from "../src/server/claim-maintenance.ts";
import { markMergedDependencies } from "../src/server/merge-watch.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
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
  const bitbucket = repositories.ensure({ provider: "bitbucket", owner: "acme", name: "app", defaultBranch: "main" });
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
    return claims.claimNext({
      workerId: worker.id, providers: ["claude"],
      requestId: `00000000-0000-4000-8000-${String(request).padStart(12, "0")}`,
    })?.job.id ?? null;
  };

  return {
    jobs, pair, claimedId, path,
    close: () => {
      db.close();
      workers.close();
      repositories.close();
      claims.close();
      jobs.close();
    },
    bitbucketId: bitbucket.id,
  };
}

test.each(["pull_request_open", "not_merged"])(
  "a job waits while the job it depends on is done but its pull request is %s",
  (status) => withFactory(({ jobs, pair, claimedId }) => {
    const { first, second } = pair(status, 7);

    expect(jobs.waitsFor([second.id]).get(second.id)).toEqual([
      { id: first.id, title: "First", state: "done", unmergedPullRequest: 7 },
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
  }));

// The factory cannot ask Bitbucket whether a pull request was merged, so waiting would never end.
test("a Bitbucket pull request holds nothing back", () => withFactory(({ pair, claimedId, bitbucketId }) => {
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
      merged: async (owner, name, number) => {
        asked.push(`${owner}/${name}#${number}`);

        if (number === 9) {
          throw new Error("GitHub is down");
        }

        return number === 7;
      },
    });

    expect(asked.sort()).toEqual(["acme/app#7", "acme/app#8", "acme/app#9"]);
    expect(jobs.waitsFor([open.second.id, closed.second.id, broken.second.id]).size).toBe(2);
    expect(claimedId()).toBe(open.second.id);
    expect(jobs.unmergedDependencies().map((item) => item.number).sort()).toEqual([8, 9]);
  }));

test("GitHub is not asked about pull requests nothing is waiting for", () => withFactory(({ jobs, pair }) => {
  const { second } = pair("pull_request_open", 7);

  jobs.setDependencies(second.id, []);

  expect(jobs.unmergedDependencies()).toEqual([]);
}));

test("the server's housekeeping notices a merge on its own", () => withFactory(async ({ jobs, pair, path }) => {
  const { second } = pair("pull_request_open", 7);
  const maintenance = startClaimMaintenance(path, () => ({ merged: async () => true }));

  try {
    await vi.waitFor(() => expect(jobs.waitsFor([second.id]).size).toBe(0));
  } finally {
    maintenance.stop();
  }
}));
