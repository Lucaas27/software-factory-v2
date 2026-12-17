import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { AgentRun } from "../src/agents/runner.ts";
import type { DeliveryReport } from "../src/delivery/report.ts";
import type { LeadDecision } from "../src/lead/decision.ts";
import { createLeadRound, type LeadClient } from "../src/server/lead-round.ts";
import { mergePendingPullRequests } from "../src/server/merge-pending.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob } from "../src/workers/execution.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

// The whole way from a goal to merged work, through the real worker, claims, rounds and merge loop. Only the agents
// and GitHub are stand-ins.

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) {
    clean();
  }
  cleanLead();
});

const no = { release: false, spending: false, access: false, data_deletion: false, product_change: false };
const commit = (n: number) => String(n).repeat(40);

type Decide = (prompt: string) => Partial<LeadDecision> & Pick<LeadDecision, "action">;

/** A factory whose planner writes these plans in turn, whose lead decides like this, and whose work changes this. */
function factory(options: { plans: object[]; decide: Decide; patch?: string }) {
  const f = openLead();
  const now = () => f.clock.now;
  const claims = new ClaimStore(f.path, { now });
  const workers = new WorkerCredentialStore(f.path);
  const { credential } = workers.redeemEnrollment(
    workers.issueEnrollment({ name: "worker", providers: ["claude"] }).token,
  );
  const dir = mkdtempSync(join(tmpdir(), "factory-flow-"));
  const api = createWorkerApi({ claims, now });
  const plans = [...options.plans];
  const pulls: { headSha: string; state: "open" | "merged" }[] = [];
  const builds: string[] = [];
  const looks: string[] = [];
  const client: LeadClient = {
    look: async (_target, number) => ({ ...pulls[number - 1], conflicting: false }),
    checks: async () => ({ state: "passed", failed: [] }),
    changedFiles: async () => ({
      files: [{ path: "db/7.sql", patch: options.patch ?? "+CREATE TABLE baskets (id TEXT);" }],
      changedLines: 1,
    }),
    retryFailedChecks: async () => false,
    workflowSecrets: async () => new Set<string>(),
    close: async () => {},
  };
  const round = createLeadRound(f.path, { client: () => client, now });
  cleanups.push(() => {
    round.close();
    claims.close();
    workers.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const work = (lane?: "lead") =>
    executeOneJob({
      apiUrl: "http://127.0.0.1:3000",
      credential,
      ...(lane ? { lane } : {}),
      repositories: new Map([
        [f.repository.id, { repositoryPath: "/repo", workspaceRoot: dir, baseCommit: commit(0), hooksPath: dir }],
      ]),
      runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
      supportedProviders: ["claude"],
      platform: "linux",
      safetyMarginMs: 100,
      inspectRepositoryConfig: async () => [],
      createWorkspace: async () => ({ path: join(dir, randomUUID()), branch: "feat/work", commit: commit(0) }),
      verify: async () => true,
      // What a sent-back job left on the worker the first time round.
      savedWork: async () => ({ commit: commit(9), since: commit(0), generation: 1 }),
      isUnchanged: async () => false,
      listCommits: async () => [],
      publish: { tokens: { github: "token" } },
      deliver: async (): Promise<DeliveryReport> => {
        pulls.push({ headSha: commit(pulls.length + 1), state: "open" });

        return {
          status: "pull_request_open",
          branch: "feat/work",
          headSha: pulls.at(-1)!.headSha,
          pullRequestNumber: pulls.length,
          pullRequestUrl: `https://github.com/acme/shop/pull/${pulls.length}`,
          detail: "Opened.",
        };
      },
      fetch: (async (input: string, init: RequestInit) =>
        api(input.split("/").pop() as Parameters<typeof api>[0], new Request(input, init))) as typeof fetch,
      start: async (config, prompt): Promise<AgentRun> => {
        const env = config.env!;

        if (env.FACTORY_DECISION_FILE) {
          looks.push(prompt);
          writeFileSync(
            env.FACTORY_DECISION_FILE,
            JSON.stringify({ reason: "Looked at it.", stops: no, ...options.decide(prompt) }),
          );
        } else if (env.FACTORY_PLAN_FILE) {
          writeFileSync(env.FACTORY_PLAN_FILE, JSON.stringify(plans.shift()));
        } else {
          builds.push(prompt);
        }

        return {
          completion: Promise.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" }),
          stop: async () => {},
        };
      },
    });
  const merger = {
    tryMerge: async (_owner: string, _name: string, pull: { number: number; headSha: string }) => {
      if (pulls[pull.number - 1].headSha !== pull.headSha) {
        throw new Error("Not the commit that was reviewed");
      }
      pulls[pull.number - 1].state = "merged";

      return { merged: true as const };
    },
  };
  /** Lets everything that runs by itself run, until there is nothing left to do. */
  const settle = async (rounds = 25) => {
    for (let turn = 0; turn < rounds; turn++) {
      f.clock.now += 30_000;
      // As the server's own upkeep does.
      f.goals.startReadyPhases();
      await round.run();
      await work("lead");
      await work();
      await mergePendingPullRequests(f.jobs, merger, { now });
    }
  };

  return { ...f, settle, pulls, builds, looks };
}

test("a goal goes from plan to merged work, phase after phase, with no word from the owner", async () => {
  let reviews = 0;
  const f = factory({
    plans: [
      {
        summary: "The basket, then paying.",
        phases: [
          { title: "Basket", description: "Keep things in a basket." },
          { title: "Paying", description: "Pay for the basket." },
        ],
      },
      { summary: "One job.", jobs: [{ title: "Add a basket" }] },
      { summary: "One job.", jobs: [{ title: "Pay for it" }] },
    ],
    decide: (prompt) =>
      prompt.includes('"approve"')
        ? { action: "approve" }
        : reviews++ === 0
          ? { action: "send_back", text: "Keep the basket after a reload." }
          : { action: "merge" },
  });
  const goal = f.goal("A shop");
  await f.settle();

  expect(f.lead.waiting()).toEqual([]);
  expect(f.goals.summary(goal.id)).toMatchObject({ progress: "done", phases: { total: 2, done: 2 } });
  // The first job was built twice, the second time with what the lead said.
  expect(f.builds).toHaveLength(3);
  expect(f.builds[0]).not.toContain("Keep the basket after a reload.");
  expect(f.builds[1]).toContain("Keep the basket after a reload.");
  expect(f.pulls.map(({ state }) => state)).toEqual(["open", "merged", "merged"]);
  // Three plans and three reviews, and nothing looked at twice.
  expect(f.looks).toHaveLength(6);
  const [basket] = f.goals.childrenOf(goal.id);
  const [job] = f.goals.jobsOf(basket.id);
  expect(f.lead.decisions({ jobId: job.id }).map(({ action }) => action)).toEqual(["merge", "send_back"]);
});

test("a change that drops a table waits for Allow, and a reply in words does not let it through", async () => {
  const f = factory({
    plans: [],
    decide: () => ({ action: "merge" }),
    patch: "@@ -0,0 +1 @@\n+DROP TABLE carts;",
  });
  const { id } = f.job("Remove the old carts");
  await f.settle(6);

  const [first] = f.lead.waiting();
  expect(first).toMatchObject({
    subject: { jobId: id },
    stops: ["data_deletion"],
    matches: [{ path: "db/7.sql", line: expect.stringContaining("DROP TABLE carts;") }],
  });
  expect(f.pulls).toMatchObject([{ state: "open" }]);

  f.lead.reply(first.id, "Yes, go ahead and merge it, I allow it.");
  await f.settle(6);

  const [second] = f.lead.waiting();
  expect(second.id).not.toBe(first.id);
  expect(second.stops).toEqual(["data_deletion"]);
  expect(f.looks.at(-1)).toContain("go ahead and merge it");
  expect(f.pulls).toMatchObject([{ state: "open" }]);

  f.lead.allow(second.id);
  await f.settle(6);

  expect(f.lead.waiting()).toEqual([]);
  expect(f.pulls).toMatchObject([{ state: "merged" }]);
  expect(f.jobs.get(id)!.state).toBe("done");
});
