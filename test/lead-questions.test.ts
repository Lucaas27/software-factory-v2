import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { leadLimits } from "../src/lead/decision.ts";
import { createLeadRound } from "../src/server/lead-round.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { applyDecision } from "../src/storage/lead-apply.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob } from "../src/workers/execution.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) {
    clean();
  }
  cleanLead();
});

const stops = { release: false, spending: false, access: false, data_deletion: false, product_change: false };

function setup() {
  const f = openLead();
  const round = createLeadRound(f.path, { client: () => null, now: () => f.clock.now });
  const claims = new ClaimStore(f.path, { now: () => f.clock.now });
  const workers = new WorkerCredentialStore(f.path);
  const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: ["claude"] }).token);
  cleanups.push(() => {
    round.close();
    claims.close();
    workers.close();
  });
  const claim = () => claims.claimForCredential(credential, randomUUID());
  /** A job whose question the lead left to the owner, which then waited too long. */
  const parked = async (question = "Which colour?", secrets?: string[]) => {
    const { id } = f.job();
    f.asking(id, question, secrets);
    if (!secrets) {
      f.lead.ask({ subject: { jobId: id }, kind: "question", question, recommendation: "Blue", reason: "A choice." });
    }
    await round.run();
    f.clock.now += leadLimits.questionWaitMs;
    await round.run();

    return id;
  };

  return { ...f, round, claims, claim, credential, parked };
}

const attempts = (f: ReturnType<typeof setup>, id: string) =>
  f.db
    .prepare("SELECT state FROM job_attempts WHERE job_id = ? ORDER BY generation")
    .all(id)
    .map((row) => row.state);

test("a question that waits 30 minutes gives its place back, and stays a question for the owner", async () => {
  const f = setup();
  const id = await f.parked();

  expect(attempts(f, id)).toEqual(["interrupted"]);
  expect(f.jobs.awaitsAnswer(id)).toBe(true);
  // Still one open question, and no run to find out why the job "failed", however often it looks.
  f.clock.now += 60_000;
  await f.round.run();
  expect(f.lead.items()).toMatchObject([{ kind: "question", question: "Which colour?", subject: { jobId: id } }]);
  expect(f.db.prepare("SELECT COUNT(*) AS n FROM lead_runs").get()).toEqual({ n: 0 });
});

test("the owner's reply queues a parked job with the question and the answer", async () => {
  const f = setup();
  const id = await f.parked();
  f.lead.reply(f.lead.items()[0].id, "Green, please.");

  expect(f.jobs.get(id)?.state).toBe("queued");
  expect(f.jobs.question(id)?.answer).toBe("Green, please.");
  await f.round.run();
  expect(f.lead.items()).toEqual([]);
  const lease = f.claim();
  expect(lease).toMatchObject({ generation: 2, job: { id } });
  expect(lease?.feedback).toContain("Which colour?");
  expect(lease?.feedback).toContain("Green, please.");
});

test("an answer given on the job itself does the same, even past the attempt limit", async () => {
  const f = setup();
  const settings = f.settings.get();
  f.settings.update({ ...settings, deliveryMode: "auto_merge", maxAttempts: 1 });
  const id = await f.parked();
  f.jobs.answer(id, "Green");
  expect(f.jobs.get(id)?.state).toBe("queued");
  expect(() => f.jobs.answer(id, "Red")).toThrow();
});

test("a reply while the agent still waits goes straight to it", () => {
  const f = setup();
  const { id } = f.job();
  f.asking(id, "Which colour?");
  const item = f.lead.ask({ subject: { jobId: id }, kind: "question", question: "Which colour?", reason: "r" });
  f.lead.reply(item, "Green");

  expect(f.jobs.question(id)).toMatchObject({ answer: "Green" });
  expect(f.jobs.question(id)).not.toHaveProperty("byLead");
  expect(f.jobs.get(id)?.state).toBe("waiting");
});

test("a request for a secret is always the owner's, waiting or parked", async () => {
  const f = setup();
  const id = await f.parked("I need the key.", ["SHOP_KEY"]);
  expect(f.lead.items()).toMatchObject([{ kind: "question", question: "I need the key.", subject: { jobId: id } }]);
  expect(f.lead.work().needs).toEqual([]);

  f.clock.now += leadLimits.questionWaitMs;
  await f.round.run();
  expect(f.jobs.awaitsAnswer(id)).toBe(true);
  f.jobs.answer(id, "Added SHOP_KEY");
  expect(f.jobs.get(id)?.state).toBe("queued");
});

test("when the owner allows a parked question's answer, the lead answers it", async () => {
  const f = setup();
  const { id } = f.job();
  f.asking(id, "May I use the paid plan?");
  const item = f.lead.ask({
    subject: { jobId: id },
    kind: "question",
    stops: ["spending"],
    question: "The agent wants the paid plan.",
    reason: "It costs money.",
  });
  f.clock.now += leadLimits.questionWaitMs;
  await f.round.run();
  expect(f.jobs.awaitsAnswer(id)).toBe(true);
  f.lead.allow(item);
  await f.round.run();

  const run = f.db.prepare("SELECT id, kind FROM lead_runs WHERE state = 'queued'").get() as { id: string };
  expect(run).toMatchObject({ kind: "question" });
  f.lead.report(run.id, { action: "answer", reason: "Allowed.", text: "Yes.", stops: { ...stops, spending: true } });
  expect(applyDecision(f.db, run.id, { headSha: null, matches: [], checks: "none", failed: [] }, f.clock.now)).toBe(
    "applied",
  );
  expect(f.jobs.question(id)).toMatchObject({ answer: "Yes.", byLead: true });
  expect(f.jobs.get(id)?.state).toBe("queued");
});

test("feedback given before is kept next to the answer", async () => {
  const f = setup();
  const { id } = f.job();
  f.delivered(id);
  f.jobs.sendBack(id, f.jobs.get(id)!.version, "The total is wrong.");
  f.asking(id, "Which colour?");
  f.lead.ask({ subject: { jobId: id }, kind: "question", question: "Which colour?", reason: "r" });
  f.clock.now += leadLimits.questionWaitMs;
  await f.round.run();
  f.jobs.answer(id, "Green");
  const feedback = f.claim()?.feedback;
  expect(feedback).toContain("The total is wrong.");
  expect(feedback).toContain("Green");
});

test("a planner whose question was parked is given the answer too", async () => {
  const f = setup();
  const goal = f.goal();
  const planner = goal.plannerJobId!;
  f.asking(planner, "Which country first?");
  f.lead.ask({ subject: { jobId: planner }, kind: "question", question: "Which country first?", reason: "r" });
  f.clock.now += leadLimits.questionWaitMs;
  await f.round.run();
  f.lead.reply(f.lead.items()[0].id, "Portugal");
  const lease = f.claim()!;
  expect(lease.plan?.goalId).toBe(goal.id);

  const dir = mkdtempSync(join(tmpdir(), "factory-parked-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const prompts: string[] = [];
  await executeOneJob({
    apiUrl: "http://127.0.0.1:3000",
    credential: f.credential,
    repositories: new Map([
      [f.repository.id, { repositoryPath: "/repo", workspaceRoot: dir, baseCommit: "b".repeat(40) }],
    ]),
    runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 1_000, maxOutputBytes: 10_000 },
    supportedProviders: ["claude"],
    platform: "linux",
    safetyMarginMs: 100,
    inspectRepositoryConfig: async () => [],
    createWorkspace: async () => ({ path: join(dir, "job"), branch: "chore/plan", commit: "b".repeat(40) }),
    verify: async () => true,
    fetch: (async (input: string, init: RequestInit) => {
      const action = input.split("/").pop();
      const body = JSON.parse(String(init.body)) as { state?: string };
      return Response.json(
        action === "claim"
          ? { lease, serverNow: f.clock.now }
          : { job: { id: planner, state: body.state }, expiresAt: f.clock.now + 60_000, serverNow: f.clock.now },
      );
    }) as typeof fetch,
    start: async (config, prompt) => {
      prompts.push(prompt);
      writeFileSync(
        config.env!.FACTORY_PLAN_FILE!,
        JSON.stringify({ summary: "One job.", jobs: [{ title: "Sell in Portugal" }] }),
      );
      return { completion: Promise.resolve({ sessionId: "s", stdout: "", stderr: "" }), stop: async () => {} };
    },
  });
  expect(prompts[0]).toContain("Which country first?");
  expect(prompts[0]).toContain("Portugal");
});

test("a reply to a question raised by code starts a lead run with the reply, and is not asked again", async () => {
  const f = setup();
  const { id } = f.job();
  f.delivered(id, { closed: 1 });
  await f.round.run();
  const [item] = f.lead.items();
  expect(item.question).toContain("closed without merging");
  f.lead.reply(item.id, "I closed it by mistake. Do it again with a smaller basket.");
  await f.round.run();

  expect(f.lead.items()).toEqual([]);
  const run = f.db.prepare("SELECT kind, material FROM lead_runs").get() as { kind: string; material: string };
  expect(run.kind).toBe("review");
  expect(run.material).toContain("a smaller basket");
});

test("a reply about a plan hands it to the lead with the reply, but a new project's goes to its planner", async () => {
  const f = setup();
  const goal = f.planned();
  f.goals.say(goal.id, "Make it smaller.");
  f.writePlan(goal.id, { summary: "Smaller.", jobs: [{ title: "Add a small basket" }] });
  await f.round.run();
  f.lead.reply(f.lead.items()[0].id, "Fine if it stays under three jobs.");
  expect(f.lead.work()).toMatchObject({ needs: [{ kind: "plan", subject: { goalId: goal.id } }], questions: [] });

  const fresh = f.planned(undefined, "A new shop");
  f.db.prepare("UPDATE goals SET new_project = 1 WHERE id = ?").run(fresh.id);
  f.lead.closeItemsFor({ goalId: goal.id });
  await f.round.run();
  const item = f.lead.items().find(({ subject }) => "goalId" in subject && subject.goalId === fresh.id)!;
  f.lead.reply(item.id, "Call it Basket.");
  expect(f.goals.messages(fresh.id).at(-1)).toMatchObject({ author: "you", text: "Call it Basket." });
  expect(f.jobs.get(fresh.plannerJobId!)?.state).toBe("queued");
});
