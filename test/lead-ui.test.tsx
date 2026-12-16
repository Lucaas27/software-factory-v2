import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import type { GoalDetail, GoalSummary } from "../src/components/dashboard/api";
import { LeadUsage } from "../src/components/dashboard/usage-stats";
import { goalStatus } from "../src/components/goals/goal-cards";
import { GoalChat } from "../src/components/goals/goal-chat";
import type { WaitingItem } from "../src/components/lead/api";
import { DecisionList } from "../src/components/lead/lead-notes";
import { RepositoryLeadSwitch, whyNoLead } from "../src/components/lead/lead-settings";
import { aboutGoal, aboutJob, NeedsYouList } from "../src/components/lead/needs-you";
import { RecentJobList } from "../src/components/pages/dashboard-page";
import { attention } from "../src/components/shell/attention";
import { JobBoard } from "../src/components/work/job-board";
import { stageOf } from "../src/components/work/stages";
import type { Job } from "../src/jobs/model.ts";
import type { Repository } from "../src/repositories/model.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

afterEach(cleanLead);

const item = (over: Partial<WaitingItem> = {}): WaitingItem => ({
  id: "0c6c7f3c-6a5e-4a53-9a5e-0d6f4f6c2b11",
  subject: { jobId: "c73e536e-4e16-4328-8ea4-ad5bf3dfc478" },
  kind: "review",
  stops: [],
  matches: [],
  question: "Should the basket expire?",
  recommendation: null,
  reason: "The ticket does not say.",
  state: "open",
  reply: null,
  createdAt: Date.parse("2026-12-16T12:00:00Z"),
  title: "Add a basket",
  jobNumber: 12,
  repositoryId: "r",
  secrets: false,
  plannerOf: null,
  canHandOver: false,
  ...over,
});
const shown = (...items: WaitingItem[]) =>
  renderToStaticMarkup(<NeedsYouList items={items} onAllow={later} onReply={later} onHandOver={later} />);
const later = async () => {};
const repository = (over: Partial<Repository> = {}) =>
  ({
    id: "r",
    provider: "github",
    owner: "acme",
    name: "shop",
    defaultBranch: "main",
    deliveryMode: "auto_merge",
    lead: false,
    leadAgent: null,
    ...over,
  }) as Repository;
const job = (over: Partial<Job> = {}): Job => ({
  id: "c73e536e-4e16-4328-8ea4-ad5bf3dfc478",
  number: 12,
  repositoryId: "r",
  title: "Add a basket",
  description: "",
  provider: "claude",
  workerId: null,
  changeType: "feat",
  state: "ready",
  version: 3,
  createdAt: "2026-12-16T12:00:00.000Z",
  ...over,
});

test("an item raised by a stop shows the question, the advice, the matched lines and Allow", () => {
  const output = shown(
    item({
      stops: ["data_deletion"],
      matches: [{ stop: "data_deletion", path: "db/7.sql", line: "DROP TABLE carts;" }],
      recommendation: "Allow it: the table is empty.",
    }),
  );

  for (const text of [
    "#12",
    "Add a basket",
    "Should the basket expire?",
    "Allow it: the table is empty.",
    "The ticket does not say.",
    "Deleting data",
    "db/7.sql",
    "DROP TABLE carts;",
    ">Allow</button>",
    "does not allow it",
  ]) {
    expect(output).toContain(text);
  }
  expect(output).toContain('href="/work#job-c73e536e-4e16-4328-8ea4-ad5bf3dfc478"');
});

test("an item without a stop can only be answered in words", () => {
  const output = shown(item());

  expect(output).not.toContain(">Allow</button>");
  expect(output).toContain("Reply");
});

test("a plan the owner wrote about offers to let the lead decide, and links to its goal", () => {
  const plan = item({ subject: { goalId: "g" }, kind: "plan", jobNumber: null, canHandOver: true });

  expect(shown(plan)).toContain("Let the lead decide");
  expect(shown(plan)).toContain('href="/goals/g"');
  expect(shown({ ...plan, canHandOver: false })).not.toContain("Let the lead decide");
});

test("an agent that asks for variables is answered on its job, where they are sealed", () => {
  const output = shown(item({ kind: "question", secrets: true }));

  expect(output).toContain("Add them on the job");
  expect(output).not.toContain("<textarea");
});

test("nothing is shown when nothing waits", () => {
  expect(shown()).toBe("");
});

test("a goal's page shows what its plan, planner and jobs ask, and a job only its own", () => {
  const plan = item({ id: "1", subject: { goalId: "g" } });
  const planner = item({ id: "2", subject: { jobId: "p" }, plannerOf: "g" });
  const own = item({ id: "3", subject: { jobId: "j" } });
  const other = item({ id: "4", subject: { jobId: "x" } });
  const all = [plan, planner, own, other];

  expect(all.filter(aboutGoal("g", ["j"])).map(({ id }) => id)).toEqual(["1", "2", "3"]);
  expect(all.filter(aboutJob("j")).map(({ id }) => id)).toEqual(["3"]);
});

test("the store says when a plan can be handed to the lead", () => {
  const f = openLead();
  const goal = f.planned();
  f.goals.say(goal.id, "Make it smaller", f.clock.now);
  f.writePlan(goal.id, { summary: "One job.", jobs: [{ title: "Add a basket" }] });
  const jobId = f.job().id;
  f.lead.ask({ subject: { goalId: goal.id }, kind: "plan", question: "Yours?", reason: "You wrote." });
  f.lead.ask({ subject: { jobId }, kind: "review", question: "Merge?", reason: "Unsure." });

  expect(f.lead.waiting().map((open) => open.canHandOver)).toEqual([true, false]);

  f.lead.handOver(goal.id);
  f.lead.ask({ subject: { goalId: goal.id }, kind: "plan", question: "Which one?", reason: "Unsure." });

  expect(f.lead.waiting().map((open) => open.canHandOver)).toEqual([false, false]);
});

test("the lead's decisions are kept with their reason and shown with what it wrote", () => {
  const f = openLead();
  const { id } = f.job();
  const generation = f.delivered(id);
  const run = f.lead.queueRun({
    subject: { jobId: id },
    kind: "review",
    version: f.jobs.get(id)!.version,
    generation,
    material: { title: "Add a basket", small: false, sections: [] },
  })!;
  const stops = { release: false, spending: false, access: false, data_deletion: false, product_change: false };
  f.lead.report(run, { action: "send_back", reason: "No test covers it.", text: "Add a test.", stops });

  expect(f.lead.decisions({ jobId: id })).toEqual([]);

  f.lead.settleRun(run, "applied", "send_back");
  const decisions = f.lead.decisions({ jobId: id });

  expect(decisions).toEqual([
    { id: run, action: "send_back", reason: "No test covers it.", text: "Add a test.", decidedAt: f.clock.now },
  ]);

  const output = renderToStaticMarkup(<DecisionList decisions={decisions} />);
  expect(output).toContain("Sent it back");
  expect(output).toContain("No test covers it.");
  expect(output).toContain("Add a test.");
  expect(renderToStaticMarkup(<DecisionList decisions={[]} />)).toBe("");
});

test("lead runs are on no board and in no goal's count, but in the usage with a row of their own", () => {
  const f = openLead();
  const { id } = f.job();
  const generation = f.delivered(id);
  const run = f.lead.queueRun({
    subject: { jobId: id },
    kind: "review",
    version: f.jobs.get(id)!.version,
    generation,
    material: { title: "Add a basket", small: false, sections: [] },
  })!;
  const leadJob = f.lead.run(run)!.jobId;
  f.attempt(leadJob, "ready");
  const goal = f.goal();
  f.db.prepare("UPDATE jobs SET goal_id = ? WHERE id = ?").run(goal.id, id);

  for (const jobId of [id, leadJob]) {
    f.db
      .prepare(`
      INSERT INTO job_usage (id, job_id, generation, provider, input_tokens, output_tokens, cache_read_tokens,
        cache_write_tokens, cost_usd, created_at) VALUES (?, ?, 1, 'claude', 1000, 200, 0, 0, 0.5, ?)
    `)
      .run(`usage-${jobId}`, jobId, Date.now());
  }

  expect(f.jobs.list().jobs.map((listed) => listed.id)).not.toContain(leadJob);
  expect(f.goals.summary(goal.id)!.jobs).toMatchObject({ total: 1, ready: 1 });
  const usage = f.jobs.usageSummary(7);
  expect(usage.total).toMatchObject({ runs: 2, costUsd: 1 });
  expect(usage.lead).toMatchObject({ runs: 1, inputTokens: 1000, outputTokens: 200, costUsd: 0.5 });

  const output = renderToStaticMarkup(<LeadUsage lead={usage.lead} />);
  expect(output).toContain("Lead agent");
  expect(output).toContain("$0.50");
  expect(output).toContain("1 run");
  expect(renderToStaticMarkup(<LeadUsage lead={{ ...usage.lead, runs: 0 }} />)).toBe("");
});

test("a job whose agent gave its place back waits for the owner; it has not failed", () => {
  const f = openLead();
  const goal = f.goal();
  const { id } = f.job();
  f.db.prepare("UPDATE jobs SET goal_id = ? WHERE id = ?").run(goal.id, id);
  f.asking(id, "Which currency?");
  f.lead.ask({ subject: { jobId: id }, kind: "question", question: "Which currency?", reason: "A product choice." });
  f.jobs.parkQuestion(id, f.jobs.get(id)!.version);

  expect(f.jobs.get(id)!.state).toBe("interrupted");
  expect([...f.jobs.parkedIds([id])]).toEqual([id]);
  expect(f.goals.summary(goal.id)!.jobs.failed).toBe(0);
  expect(f.goals.jobsOf(goal.id)[0]).toMatchObject({ parked: true });

  const parked = job({ state: "interrupted", parked: true });
  expect(stageOf(parked)).toBe("run");
  expect(attention([parked])).toEqual({ count: 1, asking: 1 });
  const board = renderToStaticMarkup(
    <JobBoard jobs={[parked]} repositories={[]} showRepository={false} onOpen={() => {}} onRefresh={later} />,
  );
  expect(board).toContain("waiting for you");
  expect(board).not.toContain("interrupted");
  expect(board).not.toContain("Needs attention");
});

test("what the lead is dealing with does not read as waiting for the owner", () => {
  const f = openLead();
  const { id } = f.job();
  f.delivered(id);
  const goal = f.planned();

  expect([...f.jobs.withLeadIds([id])]).toEqual([id]);
  expect(f.goals.summary(goal.id)).toMatchObject({ progress: "plan_ready", withLead: true });

  f.lead.ask({ subject: { jobId: id }, kind: "review", question: "Merge?", reason: "Unsure." });
  f.lead.ask({ subject: { goalId: goal.id }, kind: "plan", question: "Good?", reason: "Unsure." });
  expect(f.jobs.withLeadIds([id]).size).toBe(0);
  expect(f.goals.summary(goal.id)!.withLead).toBeUndefined();

  const other = f.job("Another");
  f.delivered(other.id);
  expect(f.jobs.withLeadIds([other.id]).size).toBe(1);
  f.lead.setSettings({ paused: true });
  expect(f.jobs.withLeadIds([other.id]).size).toBe(0);

  expect(attention([job({ withLead: true }), job({ state: "waiting", withLead: true }), job()])).toEqual({
    count: 1,
    asking: 0,
  });
  const ready = { progress: "plan_ready" } as GoalSummary;
  expect(goalStatus(ready)).toEqual({ words: "Plan ready for you", tone: "warning" });
  expect(goalStatus({ ...ready, withLead: true })).toEqual({ words: "With the lead agent", tone: "info" });
});

test("a message the lead wrote to the planner is not shown as the owner's", () => {
  const detail = {
    goal: { id: "g", state: "draft", provider: "claude" },
    messages: [{ id: 1, author: "you", byLead: true, text: "Split the second job.", createdAt: Date.now() }],
  } as unknown as GoalDetail;
  const output = renderToStaticMarkup(<GoalChat detail={detail} />);

  expect(output).toContain("Lead agent");
  expect(output).not.toContain(">You ");
});

test("the switch says why a repository cannot use the lead", () => {
  expect(whyNoLead(repository(), "manual")).toBeNull();
  expect(whyNoLead(repository({ deliveryMode: null }), "auto_merge")).toBeNull();
  expect(whyNoLead(repository({ deliveryMode: null }), "open_pr")).toContain("merge");
  expect(whyNoLead(repository({ deliveryMode: "open_pr" }), "auto_merge")).toContain("merge");
  expect(whyNoLead(repository({ provider: "bitbucket" }), "auto_merge")).toContain("GitHub");

  const off = renderToStaticMarkup(
    <RepositoryLeadSwitch repository={repository({ deliveryMode: "open_pr" })} mode="manual" onChange={() => {}} />,
  );
  expect(off).toContain("disabled");
  expect(off).toContain("merge");

  const on = renderToStaticMarkup(
    <RepositoryLeadSwitch repository={repository({ lead: true })} mode="manual" onChange={() => {}} />,
  );
  expect(on).toContain('aria-checked="true"');
  expect(on).not.toContain("disabled=");
});

test("the newest jobs say that one waits for the owner, not that it was interrupted", () => {
  const output = renderToStaticMarkup(<RecentJobList jobs={[job({ state: "interrupted", parked: true })]} />);

  expect(output).toContain("waiting for you");
  expect(output).not.toContain("interrupted");
});

test("on the job itself an agent's question is answered in the job's own form", () => {
  const question = item({ kind: "question", recommendation: "Euro." });
  const output = renderToStaticMarkup(
    <NeedsYouList items={[question]} onJob onAllow={later} onReply={later} onHandOver={later} />,
  );

  expect(output).toContain("Euro.");
  expect(output).toContain("below");
  expect(output).not.toContain("<textarea");
  expect(shown(question)).toContain("<textarea");
});
