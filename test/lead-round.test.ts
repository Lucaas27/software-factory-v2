import { randomUUID } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { ProviderError } from "../src/delivery/providers.ts";
import type { LeadDecision } from "../src/lead/decision.ts";
import { createLeadRound, type LeadClient } from "../src/server/lead-round.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

afterEach(cleanLead);

const head = "a".repeat(40);
const no = { release: false, spending: false, access: false, data_deletion: false, product_change: false };
const decision = (input: Partial<LeadDecision> & Pick<LeadDecision, "action">) => ({
  reason: "Good.",
  stops: no,
  ...input,
});

function setup(options: Parameters<typeof openLead>[0] = {}) {
  const factory = openLead(options);
  const client = {
    look: vi.fn<LeadClient["look"]>(async () => ({ state: "open", headSha: head, conflicting: false })),
    checks: vi.fn<LeadClient["checks"]>(async () => ({ state: "passed", failed: [] })),
    changedFiles: vi.fn<LeadClient["changedFiles"]>(async () => ({
      files: [{ path: "src/basket.ts", patch: "+const a = 1;" }],
      changedLines: 1,
    })),
    workflowSecrets: vi.fn<LeadClient["workflowSecrets"]>(async () => new Set<string>()),
    close: vi.fn<LeadClient["close"]>(async () => {}),
    retryFailedChecks: vi.fn<LeadClient["retryFailedChecks"]>(async () => false),
  };
  const round = createLeadRound(factory.path, { client: () => client, now: () => factory.clock.now });
  const runs = () =>
    factory.db
      .prepare("SELECT id, kind, state, job_id, material FROM lead_runs ORDER BY created_at, rowid")
      .all()
      .map((row) => row as { id: string; kind: string; state: string; job_id: string; material: string });
  /** A later round, after the pause between looks at GitHub. */
  const next = async (ms = 60_000) => {
    factory.clock.now += ms;
    await round.run();
  };

  return { ...factory, client, round, runs, next };
}

test("a review is queued only once the checks have finished", async () => {
  const { job, delivered, client, round, runs, next } = setup();
  delivered(job().id);
  client.checks.mockResolvedValue({ state: "running", failed: [] });
  await round.run();
  expect(runs()).toEqual([]);
  client.checks.mockResolvedValue({
    state: "failed",
    failed: [{ name: "e2e", summary: "2 failed" }],
    unfinished: true,
  });
  await next();
  expect(runs()).toEqual([]);
  client.checks.mockResolvedValue({ state: "failed", failed: [{ name: "e2e", summary: "2 failed" }] });
  await next();
  expect(runs()).toMatchObject([{ kind: "review", state: "queued" }]);
  expect(runs()[0].material).toContain("2 failed");
});

test("the material holds the ticket, the goal, the changed files, the notes and what was said before", async () => {
  const { planned, goals, jobs, delivered, db, round, runs } = setup();
  const goal = planned({ summary: "One job.", jobs: [{ title: "Add a basket", acceptanceCriteria: ["It is kept"] }] });
  const [id] = goals.approve(goal.id, goals.latestPlan(goal.id)!.plan);
  delivered(id);
  jobs.sendBack(id, 1, "Use the new button");
  const generation = delivered(id);
  db.prepare("INSERT INTO job_notes (job_id, generation, source, text, created_at) VALUES (?, ?, 'agent', ?, 0)").run(
    id,
    generation,
    "Kept it in local storage",
  );
  await round.run();
  const { material } = runs()[0];

  for (const part of ["It is kept", "Sell things.", "src/basket.ts", "Use the new button", "local storage"]) {
    expect(material).toContain(part);
  }

  expect(JSON.parse(material).small).toBe(false);
});

test.each([
  ["docs", 99, true],
  ["docs", 100, false],
  ["feat", 1, false],
] as const)("a %s change of %i lines is small: %s", async (changeType, changedLines, small) => {
  const { job, delivered, db, client, round, runs } = setup();
  const { id } = job();
  db.prepare("UPDATE jobs SET change_type = ? WHERE id = ?").run(changeType, id);
  delivered(id);
  client.changedFiles.mockResolvedValue({ files: [], changedLines });
  await round.run();
  expect(JSON.parse(runs()[0].material).small).toBe(small);
});

test("checks that run for an hour, or never appear, go to the owner", async () => {
  const { job, delivered, client, round, runs, lead, next } = setup();
  const slow = job("Slow").id;
  delivered(slow);
  client.checks.mockResolvedValue({ state: "running", failed: [] });
  await round.run();
  await next(59 * 60_000);
  expect(lead.items()).toEqual([]);
  await next(60_000);
  expect(lead.items()).toMatchObject([{ subject: { jobId: slow } }]);
  const bare = job("Bare").id;
  delivered(bare);
  client.checks.mockResolvedValue({ state: "none", failed: [] });
  await next(4 * 60_000);
  expect(lead.items()).toHaveLength(1);
  await next(60_000);
  expect(lead.items()[1]).toMatchObject({ subject: { jobId: bare } });
  expect(runs()).toEqual([]);
});

test("GitHub is asked about one pull request every 20 seconds at most", async () => {
  const { job, delivered, client, round, next } = setup();
  delivered(job().id);
  client.checks.mockResolvedValue({ state: "running", failed: [] });
  await round.run();
  await next(5_000);
  await next(5_000);
  expect(client.look).toHaveBeenCalledTimes(1);
  await next(10_000);
  expect(client.look).toHaveBeenCalledTimes(2);
});

test("a decision is applied with the commit and files as they are then", async () => {
  const { job, delivered, client, round, runs, lead, jobs, next } = setup();
  const { id } = job();
  delivered(id);
  await round.run();
  lead.report(runs()[0].id, decision({ action: "merge" }));
  client.changedFiles.mockResolvedValue({
    files: [{ path: "db/migrations/2.sql", patch: "+DROP TABLE baskets;" }],
    changedLines: 1,
  });
  await next();
  expect(jobs.pendingMerges()).toEqual([]);
  expect(lead.items()).toMatchObject([
    { stops: ["data_deletion"], matches: [{ path: "db/migrations/2.sql", line: "DROP TABLE baskets;" }] },
  ]);
});

test("a clean decision starts the merge", async () => {
  const { job, delivered, round, runs, lead, jobs, next, client } = setup();
  delivered(job().id);
  await round.run();
  lead.report(runs()[0].id, decision({ action: "merge" }));
  await next();
  expect(jobs.pendingMerges()).toHaveLength(1);
  expect(client.workflowSecrets).not.toHaveBeenCalled();
});

test("a commit pushed after the review is not merged, and is reviewed itself", async () => {
  const { job, delivered, client, round, runs, lead, jobs, next } = setup();
  delivered(job().id);
  await round.run();
  lead.report(runs()[0].id, decision({ action: "merge" }));
  client.look.mockResolvedValue({ state: "open", headSha: "b".repeat(40), conflicting: false });
  await next();
  expect(jobs.pendingMerges()).toEqual([]);
  expect(runs()[0].state).toBe("dropped");
  await next();
  expect(lead.run(runs()[1].id)).toMatchObject({ state: "queued", headSha: "b".repeat(40) });
});

test("a workflow change is compared with the secrets the default branch uses", async () => {
  const { job, delivered, client, round, runs, lead, jobs, next } = setup();
  delivered(job().id);
  await round.run();
  lead.report(runs()[0].id, decision({ action: "merge" }));
  client.changedFiles.mockResolvedValue({
    files: [{ path: ".github/workflows/ci.yml", patch: "+  key: secrets.SHOP_KEY" }],
    changedLines: 1,
  });
  client.workflowSecrets.mockResolvedValue(new Set(["SHOP_KEY"]));
  await next();
  expect(jobs.pendingMerges()).toHaveLength(1);
  expect(client.workflowSecrets).toHaveBeenCalledWith(expect.objectContaining({ name: "shop" }), "main");
});

test("too many changed files to read count as unread, so the owner decides", async () => {
  const { job, delivered, client, round, runs, lead, next } = setup();
  delivered(job().id);
  client.changedFiles.mockResolvedValue({ files: null, changedLines: 9_000 });
  await round.run();
  lead.report(runs()[0].id, decision({ action: "merge" }));
  await next();
  expect(lead.items()).toMatchObject([
    { kind: "review", matches: [{ line: expect.stringContaining("Too many changed files to check") }] },
  ]);
});

test("a GitHub error leaves everything for a later round, and an hour of them asks the owner", async () => {
  const { job, delivered, client, round, runs, lead, next } = setup();
  delivered(job().id);
  client.look.mockRejectedValue(new ProviderError("The provider did not answer in time"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  await round.run();
  expect([runs(), lead.items()]).toEqual([[], []]);
  await next(60 * 60_000);
  expect(lead.items()).toHaveLength(1);
  vi.restoreAllMocks();
});

test("a conflict, a close and a merge seen on GitHub are noted at once", async () => {
  const { job, delivered, client, round, jobs, next } = setup();
  const { id } = job();
  delivered(id);
  client.look.mockResolvedValue({ state: "open", headSha: head, conflicting: true });
  await round.run();
  await next();
  expect(jobs.get(id)?.state).toBe("queued");
  const merged = job("Merged").id;
  delivered(merged);
  client.look.mockResolvedValue({ state: "merged", headSha: head, conflicting: false });
  await next();
  await next();
  expect(jobs.get(merged)?.state).toBe("done");
});

test("plans, questions and failures are queued without asking GitHub", async () => {
  const { planned, job, asking, attempt, round, runs, client } = setup();
  planned();
  asking(job().id, "Which colour?");
  attempt(job().id, "failed");
  await round.run();
  expect(
    runs()
      .map((run) => run.kind)
      .sort(),
  ).toEqual(["failure", "plan", "question"]);
  expect(runs().find((run) => run.kind === "question")?.material).toContain("Which colour?");
  expect(client.look).not.toHaveBeenCalled();
});

test("what the owner replied is in the next run's material", async () => {
  const { job, attempt, lead, round, runs } = setup();
  const { id } = job();
  attempt(id, "failed");
  lead.ask({ subject: { jobId: id }, kind: "failure", question: "Try again?", reason: "r" });
  lead.reply(lead.items()[0].id, "Yes, with the old library.");
  await round.run();
  expect(runs()[0].material).toContain("Yes, with the old library.");
});

test("a run that fails is tried once more, then the owner is asked", async () => {
  const { job, attempt, round, runs, jobs, lead, next } = setup();
  attempt(job().id, "failed");
  await round.run();
  const own = runs()[0].job_id;
  attempt(own, "failed");
  await next();
  expect(jobs.get(own)?.state).toBe("queued");
  attempt(own, "interrupted");
  await next();
  expect(runs()[0].state).toBe("failed");
  expect(lead.items()).toMatchObject([{ kind: "failure" }]);
});

test("pausing stops the lead's runs and the merges it started; nothing new starts", async () => {
  const { job, delivered, round, runs, jobs, lead, next } = setup();
  const first = job("First").id;
  delivered(first);
  await round.run();
  lead.report(runs()[0].id, decision({ action: "merge" }));
  await next();
  expect(jobs.pendingMerges()).toHaveLength(1);
  delivered(job("Second").id);
  await next();
  lead.setSettings({ paused: true });
  await next();
  expect(jobs.pendingMerges()).toEqual([]);
  expect(runs().map((run) => run.state)).toEqual(["applied", "dropped"]);
  expect(jobs.get(runs()[1].job_id)?.state).toBe("stopped");
  await next();
  expect(runs()).toHaveLength(2);
});

test("a run about a job the owner has since acted on is stopped, not left to spend tokens", async () => {
  const { job, delivered, round, runs, jobs, next } = setup();
  const { id } = job();
  delivered(id);
  await round.run();
  jobs.sendBack(id, 1, "Make it blue");
  await next();
  expect(runs()[0].state).toBe("dropped");
  expect(jobs.get(runs()[0].job_id)?.state).toBe("stopped");
});

test("the pull request of a split job is closed, once", async () => {
  const { planned, goals, delivered, db, client, round, next } = setup();
  const goal = planned();
  const [id] = goals.approve(goal.id, goals.latestPlan(goal.id)!.plan);
  delivered(id);
  db.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(id);
  const part = goals.latestPlan(goal.id)!.plan.jobs[0];
  goals.splitJob(id, [part, part]);
  await round.run();
  await next();
  expect(client.close).toHaveBeenCalledTimes(1);
  expect(client.close).toHaveBeenCalledWith(expect.objectContaining({ name: "shop" }), 7, expect.any(String));
});

test("two rounds never run at once", async () => {
  const { job, delivered, client, round } = setup();
  delivered(job().id);
  let answer: (look: Awaited<ReturnType<LeadClient["look"]>>) => void = () => {};
  client.look.mockImplementation(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  const first = round.run();
  await vi.waitFor(() => expect(client.look).toHaveBeenCalledTimes(1));
  await round.run();
  expect(client.look).toHaveBeenCalledTimes(1);
  answer({ state: "open", headSha: head, conflicting: false });
  await first;
});

test("a failed check is run once more before the lead or the owner hears of it", async () => {
  const { job, delivered, client, round, runs, lead, next } = setup();
  delivered(job().id);
  client.checks.mockResolvedValue({ state: "failed", failed: [{ name: "android", summary: "bad download" }] });
  client.retryFailedChecks.mockResolvedValue(true);
  await round.run();
  expect(client.retryFailedChecks).toHaveBeenCalledWith(
    expect.objectContaining({ name: "shop" }),
    head,
    expect.any(Number),
  );
  expect(runs()).toEqual([]);
  client.checks.mockResolvedValue({ state: "running", failed: [] });
  await next(2 * 60 * 60_000);
  expect(lead.items()).toEqual([]);
  client.retryFailedChecks.mockResolvedValue(false);
  client.checks.mockResolvedValue({ state: "passed", failed: [] });
  await next();
  expect(runs()).toMatchObject([{ kind: "review", state: "queued" }]);
});

test("a check that cannot be run again goes to the lead as it is", async () => {
  const { job, delivered, client, round, runs } = setup();
  delivered(job().id);
  client.checks.mockResolvedValue({ state: "failed", failed: [{ name: "e2e", summary: "2 failed" }] });
  client.retryFailedChecks.mockRejectedValue(new ProviderError("no", 403));
  await round.run();
  expect(runs()).toMatchObject([{ kind: "review", state: "queued" }]);
});

test("a question about work that has since been merged is closed, and the job finishes", async () => {
  const { job, delivered, db, lead, jobs, round, next } = setup();
  const { id } = job();
  delivered(id);
  lead.ask({ subject: { jobId: id }, kind: "review", question: "A check failed.", reason: "r" });
  await round.run();
  expect(lead.items()).toHaveLength(1);
  db.prepare("UPDATE job_deliveries SET status = 'merged' WHERE job_id = ?").run(id);
  await next();
  await next();
  expect(lead.items()).toEqual([]);
  expect(jobs.get(id)?.state).toBe("done");
});

test("an answer about missing checks is not asked for again when the merge is then given up", async () => {
  const { job, delivered, client, lead, jobs, runs, round, next } = setup();
  const { id } = job();
  delivered(id);
  client.checks.mockResolvedValue({ state: "none", failed: [] });
  await round.run();
  await next(6 * 60_000);
  lead.reply(lead.items()[0].id, "merge it anyway");
  jobs.approveMerge(id, jobs.get(id)!.version, { by: "lead", unchecked: [] });
  jobs.giveUpMerge(id, 1, "A branch rule still blocks the merge.");
  await next();
  expect(lead.items()).toEqual([]);
  expect(runs()).toMatchObject([{ kind: "review", state: "queued" }]);
});

/** A job delivered twice, and a way to keep proofs for an attempt of it. */
function withProofs() {
  const f = setup();
  const { id } = f.job();
  let at = Date.now();
  const proof = (generation: number, name: string, kind: "image" | "text", content: Buffer) => {
    const proofId = randomUUID();
    f.db
      .prepare(`
      INSERT INTO job_proofs (id, job_id, generation, name, kind, type, size, content, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
      .run(
        proofId,
        id,
        generation,
        name,
        kind,
        kind === "image" ? "image/png" : "text/plain",
        content.byteLength,
        content,
        at++,
      );
    return proofId;
  };
  const older = f.delivered(id);
  f.jobs.sendBack(id, older, "Show the basket");
  const generation = f.delivered(id);
  const material = async () => {
    await f.round.run();
    const stored = f.runs()[0].material;
    // The bytes stay with the proof, which is deleted after a week; the run keeps only which proof it was.
    expect(stored).not.toContain(png(20).toString("base64").slice(0, 12));
    return JSON.parse(stored) as {
      images: { name: string; proofId: string }[];
      sections: { heading: string; text: string }[];
    };
  };
  const proofsText = (given: Awaited<ReturnType<typeof material>>) =>
    given.sections.find((section) => section.heading === "Proofs the agent kept")?.text ?? "";

  return { older, generation, proof, material, proofsText };
}

const png = (size: number) =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size - 8, 1)]);

test("the pull request's screenshots go to the lead: the newest attempt's, at most 8, after- shots first", async () => {
  const { older, generation, proof, material, proofsText } = withProofs();
  proof(older, "after-old.png", "image", png(20));
  const ids: Record<string, string> = {};
  for (const name of ["before-home.png", "after-home.png", "before-cart.png", "after-cart.png", "a.png", "b.png"]) {
    ids[name] = proof(generation, name, "image", png(20));
  }
  for (const name of ["c.png", "d.png", "e.png", "f.png"]) {
    ids[name] = proof(generation, name, "image", png(20));
  }
  const given = await material();

  // Newest first within each group.
  expect(given.images).toEqual(
    ["after-cart.png", "after-home.png", "f.png", "e.png", "d.png", "c.png", "b.png", "a.png"].map((name) => ({
      name,
      proofId: ids[name],
    })),
  );
  for (const { name } of given.images) {
    expect(proofsText(given)).toContain(`${name}: a picture, in images/${name}`);
  }
  expect(proofsText(given)).toContain("before-home.png: a picture, which is not shown here");
  expect(proofsText(given)).toContain("before-cart.png: a picture, which is not shown here");
  expect(proofsText(given)).not.toContain("after-old.png");
});

test("a screenshot too large, or with a name that is not a plain file name, is only named", async () => {
  const { generation, proof, material, proofsText } = withProofs();
  proof(generation, "after-home.png", "image", png(20));
  proof(generation, "huge.png", "image", png(1_048_577));
  proof(generation, "../escape.png", "image", png(20));
  proof(generation, "tests.txt", "text", Buffer.from("all passed"));
  const given = await material();

  expect(given.images.map((image) => image.name)).toEqual(["after-home.png"]);
  expect(proofsText(given)).toContain("all passed");
  expect(proofsText(given)).toContain("huge.png: a picture, which is not shown here");
  expect(proofsText(given)).toContain("../escape.png: a picture, which is not shown here");
});

test("a job without screenshots gives the lead no images", async () => {
  const { job, delivered, round, runs } = setup();
  delivered(job().id);
  await round.run();
  expect(JSON.parse(runs()[0].material).images).toEqual([]);
});
