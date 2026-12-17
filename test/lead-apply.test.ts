import { afterEach, expect, test } from "vitest";
import type { LeadDecision, LeadKind } from "../src/lead/decision.ts";
import type { StopMatch } from "../src/lead/stops.ts";
import { AuditStore } from "../src/storage/audit.ts";
import type { LeadSubject } from "../src/storage/lead.ts";
import { applyDecision, type LeadFacts } from "../src/storage/lead-apply.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

afterEach(cleanLead);

const head = "a".repeat(40);
const clean: LeadFacts = { headSha: head, matches: [], checks: "passed", failed: [] };
const no = { release: false, spending: false, access: false, data_deletion: false, product_change: false };
const drop: StopMatch = { stop: "data_deletion", path: "db/1.sql", line: "DROP TABLE a;" };
type Factory = ReturnType<typeof openLead>;

const decision = (input: Partial<LeadDecision> & Pick<LeadDecision, "action">): LeadDecision => ({
  reason: "It does what the ticket asks.",
  stops: no,
  ...input,
});

/** Reports this decision on the subject as it stands now, and returns the run. */
function decide(factory: Factory, kind: LeadKind, subject: LeadSubject, input: LeadDecision): string {
  const need = factory.lead.work().needs.find((item) => JSON.stringify(item.subject) === JSON.stringify(subject));
  const id = factory.lead.queueRun({
    subject,
    kind,
    version: need!.version,
    generation: need!.generation ?? undefined,
    headSha: need!.headSha ?? undefined,
    material: { title: "t", small: false, sections: [] },
  })!;
  factory.lead.report(id, input);

  return id;
}

const review = (factory: Factory, jobId: string, input: LeadDecision, facts = clean) =>
  applyDecision(factory.db, decide(factory, "review", { jobId }, input), facts, factory.clock.now);

test("merge starts the merge of the reviewed commit, for the lead and not as the owner's approval", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  expect(review(factory, id, decision({ action: "merge" }))).toBe("applied");
  expect(factory.jobs.pendingMerges()).toMatchObject([{ jobId: id, headSha: head, approved: false }]);
  expect(factory.lead.work()).toEqual({ needs: [], steps: [], questions: [] });
});

test("accept finishes a job that changed nothing, and never one with a pull request", () => {
  const factory = openLead();
  const quiet = factory.job().id;
  factory.delivered(quiet, { status: "no_changes", number: null });
  expect(review(factory, quiet, decision({ action: "accept" }), { ...clean, headSha: null })).toBe("applied");
  expect(factory.jobs.get(quiet)?.state).toBe("done");
  const other = factory.job().id;
  factory.delivered(other);
  expect(review(factory, other, decision({ action: "accept" }))).toBe("asked");
  expect(factory.jobs.get(other)?.state).toBe("ready");
});

test("send back queues the job with the feedback, and the fourth time asks the owner", () => {
  const factory = openLead();
  const { id } = factory.job();

  for (let round = 0; round < 3; round += 1) {
    factory.delivered(id);
    expect(review(factory, id, decision({ action: "send_back", text: "Add a test" }))).toBe("applied");
    expect(factory.jobs.get(id)?.state).toBe("queued");
  }

  expect(factory.jobs.reviewNotes(id).at(-1)).toMatchObject({ kind: "rework", text: "Add a test", byLead: true });
  factory.delivered(id);
  expect(review(factory, id, decision({ action: "send_back", text: "Add a test" }))).toBe("asked");
  expect(factory.jobs.get(id)?.state).toBe("ready");
  expect(factory.lead.items()).toMatchObject([{ subject: { jobId: id }, stops: [], recommendation: "Add a test" }]);
});

test("a raised stop goes to the owner, and Allow lets that answer through", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  const paid = decision({ action: "merge", stops: { ...no, spending: true } });
  expect(review(factory, id, paid)).toBe("asked");
  expect(factory.jobs.pendingMerges()).toEqual([]);
  const [item] = factory.lead.items();
  expect(item).toMatchObject({ stops: ["spending"], matches: [] });
  factory.lead.allow(item.id);
  expect(review(factory, id, paid)).toBe("applied");
});

test("a line the rules match goes to the owner whatever the lead says; a reply does not clear it, Allow does", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  const facts = { ...clean, matches: [drop] };
  expect(review(factory, id, decision({ action: "merge" }), facts)).toBe("asked");
  expect(factory.lead.items()).toMatchObject([{ stops: ["data_deletion"], matches: [drop] }]);
  factory.lead.reply(factory.lead.items()[0].id, "Yes, go ahead, you may drop it.");
  expect(review(factory, id, decision({ action: "merge" }), facts)).toBe("asked");
  factory.lead.allow(factory.lead.items()[0].id);
  const more = { ...clean, matches: [drop, { ...drop, line: "DROP TABLE b;" }] };
  expect(review(factory, id, decision({ action: "merge" }), more)).toBe("asked");
  expect(factory.lead.items()[0].matches).toEqual([{ ...drop, line: "DROP TABLE b;" }]);
  factory.lead.allow(factory.lead.items()[0].id);
  expect(review(factory, id, decision({ action: "merge" }), more)).toBe("applied");
});

test.each(["failed", "none"] as const)("a merge with checks %s goes to the owner", (checks) => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  expect(review(factory, id, decision({ action: "merge" }), { ...clean, checks })).toBe("asked");
  expect(factory.jobs.pendingMerges()).toEqual([]);
});

test("a decision on an older commit, version or attempt is dropped, and a new one is looked for", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  expect(review(factory, id, decision({ action: "merge" }), { ...clean, headSha: "b".repeat(40) })).toBe("dropped");
  const run = decide(factory, "review", { jobId: id }, decision({ action: "merge" }));
  factory.jobs.sendBack(id, 1, "The owner was first");
  expect(applyDecision(factory.db, run, clean, factory.clock.now)).toBe("dropped");
  expect(factory.jobs.get(id)?.state).toBe("queued");
  expect(factory.jobs.pendingMerges()).toEqual([]);
  factory.delivered(id);
  expect(factory.lead.work().needs).toHaveLength(1);
});

test("a decision is carried out once", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  const run = decide(factory, "review", { jobId: id }, decision({ action: "send_back", text: "Add a test" }));
  expect(applyDecision(factory.db, run, clean, factory.clock.now)).toBe("applied");
  expect(applyDecision(factory.db, run, clean, factory.clock.now)).toBe("dropped");
  expect(factory.jobs.reviewNotes(id)).toHaveLength(1);
});

test("nothing is carried out once the lead is paused or off", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  const run = decide(factory, "review", { jobId: id }, decision({ action: "merge" }));
  factory.lead.setSettings({ paused: true });
  expect(applyDecision(factory.db, run, clean, factory.clock.now)).toBe("dropped");
  expect(factory.jobs.pendingMerges()).toEqual([]);
});

test("approve makes the plan's jobs, or its phases", () => {
  const factory = openLead();
  const { id } = factory.planned();
  const run = decide(factory, "plan", { goalId: id }, decision({ action: "approve" }));
  expect(applyDecision(factory.db, run, clean, factory.clock.now)).toBe("applied");
  expect(factory.goals.jobsOf(id)).toMatchObject([{ title: "Add a basket", held: false }]);
  const phases = [
    { title: "One", description: "First." },
    { title: "Two", description: "Second." },
  ];
  const big = factory.planned({ summary: "Two phases.", phases }).id;
  const split = decide(factory, "plan", { goalId: big }, decision({ action: "approve" }));
  expect(applyDecision(factory.db, split, clean, factory.clock.now)).toBe("applied");
  expect(factory.goals.childrenOf(big)).toHaveLength(2);
});

test("change asks the planner as the lead, and the third time asks the owner", () => {
  const factory = openLead();
  const { id } = factory.planned();
  const change = decision({ action: "change", text: "Leave out the wish list." });

  for (let round = 0; round < 2; round += 1) {
    const run = decide(factory, "plan", { goalId: id }, change);
    expect(applyDecision(factory.db, run, clean, factory.clock.now)).toBe("applied");
    expect(factory.goals.summary(id)?.progress).toBe("planning");
    factory.writePlan(id, { summary: "One job.", jobs: [{ title: "Add a basket" }] });
  }

  expect(factory.goals.messages(id)).toMatchObject([{ author: "you", byLead: true }, { byLead: true }]);
  const run = decide(factory, "plan", { goalId: id }, change);
  expect(applyDecision(factory.db, run, clean, factory.clock.now)).toBe("asked");
});

test("answer reaches the waiting agent, marked as the lead's", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.asking(id, "Which colour?");
  const run = decide(factory, "question", { jobId: id }, decision({ action: "answer", text: "Blue." }));
  expect(applyDecision(factory.db, run, clean, factory.clock.now)).toBe("applied");
  expect(factory.jobs.question(id)).toMatchObject({ answer: "Blue.", byLead: true });
});

test("ask puts the lead's question on the owner's list", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.asking(id, "Which colour?");
  const run = decide(
    factory,
    "question",
    { jobId: id },
    decision({ action: "ask_owner", text: "Blue or green?", recommendation: "Blue." }),
  );
  expect(applyDecision(factory.db, run, clean, factory.clock.now)).toBe("asked");
  expect(factory.lead.items()).toMatchObject([
    { question: "Blue or green?", recommendation: "Blue.", reason: "It does what the ticket asks.", kind: "question" },
  ]);
});

test("retry queues the failed job with guidance, twice at most and never past the attempt limit", () => {
  const factory = openLead();
  const { id } = factory.job();
  const retry = decision({ action: "retry", text: "Run the migration first." });
  const apply = (jobId: string) =>
    applyDecision(factory.db, decide(factory, "failure", { jobId }, retry), clean, factory.clock.now);
  factory.attempt(id, "failed");
  expect(apply(id)).toBe("applied");
  expect(factory.jobs.get(id)?.state).toBe("queued");
  expect(factory.jobs.reviewNotes(id)).toMatchObject([{ kind: "rework", text: "Run the migration first." }]);
  factory.attempt(id, "failed");
  expect(apply(id)).toBe("applied");
  factory.attempt(id, "failed");
  expect(apply(id)).toBe("asked");
  const worn = factory.job().id;

  for (let round = 0; round < factory.settings.get().maxAttempts; round += 1) {
    factory.attempt(worn, "failed");
  }

  expect(apply(worn)).toBe("asked");
  expect(factory.jobs.get(worn)?.state).toBe("failed");
});

test("a failed planner is queued again with the guidance", () => {
  const factory = openLead();
  const { id, plannerJobId } = factory.goal();
  factory.attempt(plannerJobId!, "failed");
  const run = decide(factory, "failure", { goalId: id }, decision({ action: "retry", text: "Write a shorter plan." }));
  expect(applyDecision(factory.db, run, clean, factory.clock.now)).toBe("applied");
  expect(factory.goals.summary(id)).toMatchObject({ progress: "planning", plannerState: "queued" });
  expect(factory.goals.messages(id)).toMatchObject([{ text: "Write a shorter plan.", byLead: true }]);
});

test("a split replaces the job: others wait for the new ones, and the goal can still be finished", () => {
  const factory = openLead();
  const { id } = factory.planned({
    summary: "Two jobs.",
    jobs: [{ title: "Basket" }, { title: "Checkout", dependsOn: [0] }],
  });
  const [basket, checkout] = factory.goals.approve(id, factory.goals.latestPlan(id)!.plan);
  factory.attempt(basket, "failed");
  const split = decision({
    action: "split",
    jobs: [
      {
        title: "Basket data",
        outcome: "",
        description: "",
        changeType: "feat",
        acceptanceCriteria: ["It is kept"],
        dependsOn: [],
        issues: [],
      },
      {
        title: "Basket page",
        outcome: "",
        description: "",
        changeType: "feat",
        acceptanceCriteria: [],
        dependsOn: [0],
        issues: [],
      },
    ],
  });
  const run = decide(factory, "failure", { jobId: basket }, split);
  expect(applyDecision(factory.db, run, clean, factory.clock.now)).toBe("applied");
  const jobs = factory.goals.jobsOf(id);
  const [data, page] = ["Basket data", "Basket page"].map((title) => jobs.find((item) => item.title === title)!.id);
  expect(factory.jobs.get(basket)).toMatchObject({ state: "failed", archived: true });
  expect(factory.jobs.dependencyIds(checkout).sort()).toEqual([data, page].sort());
  expect(factory.jobs.dependencyIds(page)).toEqual([data]);
  expect(factory.jobs.get(data)?.description).toContain("It is kept");
  expect(factory.goals.summary(id)).toMatchObject({ progress: "running", jobs: { total: 3, failed: 0 } });
  factory.db.prepare("UPDATE jobs SET state = 'done' WHERE goal_id = ? AND id <> ?").run(id, basket);
  expect(factory.goals.summary(id)?.progress).toBe("done");

  // A job a split made is not split again.
  factory.attempt(data, "failed");
  const again = decide(factory, "failure", { jobId: data }, split);
  expect(applyDecision(factory.db, again, clean, factory.clock.now)).toBe("asked");
});

test("a phase whose failed job was split is finished when the new jobs are, so the next one starts", () => {
  const factory = openLead();
  const phases = [
    { title: "One", description: "First." },
    { title: "Two", description: "Second." },
  ];
  const big = factory.planned({ summary: "Two phases.", phases }).id;
  const [first, second] = factory.goals.approvePhases(big, factory.goals.latestPlan(big)!.plan);
  factory.writePlan(first, { summary: "One job.", jobs: [{ title: "Basket" }] });
  const [basket] = factory.goals.approve(first, factory.goals.latestPlan(first)!.plan);
  factory.attempt(basket, "failed");
  const part = { outcome: "", description: "", changeType: "feat" as const, acceptanceCriteria: [], issues: [] };
  const jobs = [
    { ...part, title: "A", dependsOn: [] },
    { ...part, title: "B", dependsOn: [] },
  ];
  const run = decide(factory, "failure", { jobId: basket }, decision({ action: "split", jobs }));
  applyDecision(factory.db, run, clean, factory.clock.now);
  expect(factory.goals.startReadyPhases()).toEqual([]);
  factory.db.prepare("UPDATE jobs SET state = 'done' WHERE goal_id = ? AND id <> ?").run(first, basket);
  expect(factory.goals.startReadyPhases()).toEqual([second]);
});

test("a merge the lead started that is given up twice goes to the owner; a conflict is fixed instead", () => {
  const factory = openLead();
  const { id } = factory.job();
  const generation = factory.delivered(id);

  for (let round = 0; round < 2; round += 1) {
    expect(review(factory, id, decision({ action: "merge" }))).toBe("applied");
    factory.jobs.giveUpMerge(id, generation, "a branch rule blocks the merge.");
  }

  expect(factory.lead.work()).toMatchObject({ needs: [], questions: [{ subject: { jobId: id } }] });
  const other = factory.job().id;
  const attempt = factory.delivered(other);
  expect(review(factory, other, decision({ action: "merge" }))).toBe("applied");
  factory.jobs.giveUpMerge(other, attempt, "The pull request conflicts with the main branch.", true);
  expect(factory.lead.work().steps).toMatchObject([{ step: "fix_conflict", jobId: other }]);
  expect(factory.lead.counts({ jobId: other }).mergeGiveUps).toBe(0);
});

test("the log names the lead and its reason, and does not list its runs as jobs", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  review(factory, id, decision({ action: "send_back", text: "Add a test", reason: "No test covers it." }));
  const audit = new AuditStore(factory.path);
  const entries = audit.timeline();
  audit.close();
  expect(entries.filter((entry) => entry.actor === "lead")).toMatchObject([
    { action: "lead.send_back", jobId: id, summary: expect.stringContaining("No test covers it.") },
  ]);
  expect(entries.filter((entry) => entry.action === "job.sent_back")).toEqual([]);
  expect(entries.some((entry) => entry.summary.includes("Lead review"))).toBe(false);
  expect(factory.jobs.list().jobs.map((item) => item.id)).toEqual([id]);
});

test("an Allow covers the commit it was given for, not the work that comes after", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  const paid = decision({ action: "merge", stops: { ...no, product_change: true } });
  expect(review(factory, id, paid)).toBe("asked");
  factory.lead.allow(factory.lead.items()[0].id);
  expect(review(factory, id, decision({ action: "send_back", text: "Fix the typo" }))).toBe("applied");
  const next = "b".repeat(40);
  factory.delivered(id, { headSha: next });
  expect(review(factory, id, paid, { ...clean, headSha: next })).toBe("asked");
  expect(factory.jobs.pendingMerges()).toEqual([]);
});

test("an Allow on an agent's question does not let the same stop through at the review", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.asking(id, "Shall I add dark mode?");
  const answer = decision({ action: "answer", text: "Yes.", stops: { ...no, product_change: true } });
  const run = () =>
    applyDecision(factory.db, decide(factory, "question", { jobId: id }, answer), clean, factory.clock.now);
  expect(run()).toBe("asked");
  factory.lead.allow(factory.lead.items()[0].id);
  expect(run()).toBe("applied");
  factory.delivered(id);
  expect(review(factory, id, decision({ action: "merge", stops: { ...no, product_change: true } }))).toBe("asked");
});

test("one Allow covers a stop on that commit, whether the rules found it or the lead raised it", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  const facts = { ...clean, matches: [drop] };
  expect(review(factory, id, decision({ action: "merge" }), facts)).toBe("asked");
  factory.lead.allow(factory.lead.items()[0].id);
  expect(review(factory, id, decision({ action: "merge", stops: { ...no, data_deletion: true } }), facts)).toBe(
    "applied",
  );
});

test("an Allow on lines the rules matched does not cover what the lead raises on later work", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  const facts = { ...clean, matches: [drop] };
  expect(review(factory, id, decision({ action: "merge" }), facts)).toBe("asked");
  factory.lead.allow(factory.lead.items()[0].id);
  expect(review(factory, id, decision({ action: "send_back", text: "Add a test" }), facts)).toBe("applied");
  const next = "b".repeat(40);
  factory.delivered(id, { headSha: next });
  const raised = decision({ action: "merge", stops: { ...no, data_deletion: true } });
  expect(review(factory, id, raised, { ...clean, headSha: next })).toBe("asked");
  expect(factory.jobs.pendingMerges()).toEqual([]);
});

test("a reply in words does not clear a stop the lead raised, even if the lead stops raising it", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  expect(review(factory, id, decision({ action: "merge", stops: { ...no, spending: true } }))).toBe("asked");
  factory.lead.reply(factory.lead.items()[0].id, "What does it cost?");
  expect(review(factory, id, decision({ action: "merge" }))).toBe("asked");
  expect(factory.lead.items()).toMatchObject([{ stops: ["spending"] }]);
  expect(factory.jobs.pendingMerges()).toEqual([]);
  factory.lead.allow(factory.lead.items()[0].id);
  expect(review(factory, id, decision({ action: "merge" }))).toBe("applied");
});

test("a reply in words does not clear a stop raised on a plan", () => {
  const factory = openLead();
  const { id } = factory.planned();
  const run = (input: LeadDecision) =>
    applyDecision(factory.db, decide(factory, "plan", { goalId: id }, input), clean, factory.clock.now);
  expect(run(decision({ action: "approve", stops: { ...no, spending: true } }))).toBe("asked");
  factory.lead.reply(factory.lead.items()[0].id, "Which service is it?");
  expect(run(decision({ action: "approve" }))).toBe("asked");
  factory.lead.allow(factory.lead.items()[0].id);
  expect(run(decision({ action: "approve" }))).toBe("applied");
});

test("after a reply about a closed pull request, the lead cannot call the job done", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id, { closed: 1 });
  const [question] = factory.lead.work().questions;
  factory.lead.reply(factory.lead.ask(question), "Why was this closed?");
  expect(review(factory, id, decision({ action: "accept" }), { ...clean, headSha: null })).toBe("asked");
  expect(factory.jobs.get(id)?.state).toBe("ready");
});

function wornOut() {
  const factory = openLead();
  const { id } = factory.job();
  const fail = () => {
    factory.clock.now += 60_000;
    factory.attempt(id, "failed");
    factory.clock.now += 60_000;
  };

  for (let round = 0; round < factory.settings.get().maxAttempts; round += 1) {
    fail();
  }

  const retry = () =>
    applyDecision(
      factory.db,
      decide(factory, "failure", { jobId: id }, decision({ action: "retry", text: "Push after each step." })),
      clean,
      factory.clock.now,
    );

  return { factory, id, fail, retry };
}

test("a job out of attempts asks the owner for one more, and says that a reply gives it", () => {
  const { factory, id, retry } = wornOut();
  expect(retry()).toBe("asked");
  expect(factory.jobs.get(id)?.state).toBe("failed");
  expect(factory.lead.items()).toMatchObject([
    { stops: [], question: expect.stringMatching(/used all its attempts.*Reply/) },
  ]);
});

test("the owner's reply gives a job out of attempts one more try, and only one", () => {
  const { factory, id, fail, retry } = wornOut();
  expect(retry()).toBe("asked");
  factory.lead.reply(factory.lead.items()[0].id, "Try again");
  expect(retry()).toBe("applied");
  expect(factory.jobs.get(id)?.state).toBe("queued");
  fail();
  expect(retry()).toBe("asked");
  expect(factory.jobs.get(id)?.state).toBe("failed");
});

test("an Allow about the failure gives the try too", () => {
  const { factory, id, retry } = wornOut();
  factory.lead.ask({
    subject: { jobId: id },
    kind: "failure",
    stops: ["product_change"],
    question: "May a narrower job continue?",
    reason: "It timed out.",
  });
  factory.lead.allow(factory.lead.items()[0].id);
  expect(retry()).toBe("applied");
});

test("a reply about something else does not give a job more attempts", () => {
  const { factory, id, retry } = wornOut();
  factory.lead.reply(
    factory.lead.ask({ subject: { jobId: id }, kind: "review", question: "No checks ran.", reason: "r" }),
    "That is fine",
  );
  expect(retry()).toBe("asked");
});

const red: LeadFacts = { headSha: head, matches: [], checks: "failed", failed: ["android-build"] };

test.each([
  ["a failed check", red, /a check failed \(android-build\).*merge it anyway/],
  ["no checks", { ...red, checks: "none", failed: [] } as LeadFacts, /no checks ran on it.*merge it anyway/],
])("with %s the owner is asked once, and their answer merges that commit", (_name, facts, question) => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  expect(review(factory, id, decision({ action: "merge" }), facts)).toBe("asked");
  expect(factory.lead.items()).toMatchObject([{ question: expect.stringMatching(question) }]);
  expect(factory.jobs.pendingMerges()).toEqual([]);
  factory.lead.reply(factory.lead.items()[0].id, "merge it anyways");
  expect(review(factory, id, decision({ action: "merge" }), facts)).toBe("applied");
  expect(factory.jobs.pendingMerges()).toMatchObject([{ jobId: id, headSha: head, unchecked: facts.failed }]);
});

test("an answer about a failed check does not cover a later commit, nor does one about something else", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  factory.lead.reply(
    factory.lead.ask({
      subject: { jobId: id },
      kind: "review",
      about: `commit:${head}`,
      question: "Blue?",
      reason: "r",
    }),
    "yes",
  );
  expect(review(factory, id, decision({ action: "merge" }), red)).toBe("asked");
  factory.lead.reply(factory.lead.items()[0].id, "merge it");
  const later = "b".repeat(40);
  factory.delivered(id, { headSha: later });
  expect(review(factory, id, decision({ action: "merge" }), { ...red, headSha: later })).toBe("asked");
  expect(factory.jobs.pendingMerges()).toEqual([]);
});

test.each([
  ["no checks ran", { ...red, checks: "none", failed: [] } as LeadFacts],
  ["another check failed", red],
])("an answer given when %s does not cover a check that fails later on the same commit", (_name, asked) => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  expect(review(factory, id, decision({ action: "merge" }), asked)).toBe("asked");
  factory.lead.reply(factory.lead.items()[0].id, "merge it");
  const worse = { ...red, failed: [...asked.failed, "security"] };
  expect(review(factory, id, decision({ action: "merge" }), worse)).toBe("asked");
  expect(factory.lead.items()).toMatchObject([{ question: expect.stringContaining("security") }]);
  expect(factory.jobs.pendingMerges()).toEqual([]);
});

test("a merge of work whose checks passed is not marked as one without them", () => {
  const factory = openLead();
  const { id } = factory.job();
  factory.delivered(id);
  expect(review(factory, id, decision({ action: "merge" }))).toBe("applied");
  expect(factory.jobs.pendingMerges()).toMatchObject([{ unchecked: null }]);
});

test("a job that ran out of time with twice as long is not tried again as it is unless the owner says so, but can be split", () => {
  const factory = openLead();
  const { id } = factory.job();
  const timeOut = (moreTime: 0 | 1) => {
    const generation = factory.attempt(id, "failed");
    factory.db
      .prepare("UPDATE job_attempts SET timed_out = 1, more_time = ? WHERE job_id = ? AND generation = ?")
      .run(moreTime, id, generation);
    factory.clock.now += 1_000;
  };
  const decideOn = (input: LeadDecision) =>
    applyDecision(factory.db, decide(factory, "failure", { jobId: id }, input), clean, factory.clock.now);
  const retry = () => decideOn(decision({ action: "retry", text: "Push after each step." }));
  timeOut(0);
  expect(retry()).toBe("applied");
  timeOut(1);
  expect(retry()).toBe("asked");
  expect(factory.jobs.get(id)?.state).toBe("failed");
  factory.lead.reply(factory.lead.items()[0].id, "Split it");
  const part = (title: string) => ({
    title,
    outcome: "Part of it works.",
    description: "1. Do it.",
    changeType: "feat" as const,
    acceptanceCriteria: ["It works"],
    issues: [],
    dependsOn: [],
  });
  expect(decideOn(decision({ action: "split", jobs: [part("One"), part("Two")] }))).toBe("applied");
});
