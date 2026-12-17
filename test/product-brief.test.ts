import { afterEach, expect, test } from "vitest";
import { goalPlan, plannerPrompt } from "../src/goals/plan.ts";
import { handleSlack, type SlackDeps } from "../src/slack/handle.ts";
import { briefMessage } from "../src/slack/messages.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { leadWork } from "../src/storage/lead-needs.ts";
import { SlackStore } from "../src/storage/slack.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const closing: { close(): void }[] = [];
afterEach(() => {
  for (const store of closing.splice(0)) {
    store.close();
  }
  cleanLead();
});

const brief = "A shop for one bakery.\n\nPeople see today's bread and reserve a loaf.";
const plan = {
  summary: "Two goals.",
  brief,
  phases: [
    { title: "Show today's bread", description: "A page listing what is baked today." },
    { title: "Reserve a loaf", description: "A button that holds a loaf until noon." },
  ],
};
const owner = "U0OWNER";

function open(options: { on?: boolean } = {}) {
  const f = openLead(options);
  const slack = new SlackStore(f.path, { now: () => f.clock.now });
  closing.push(slack);
  slack.setOwner(owner);
  const said: string[] = [];
  const deps: SlackDeps = {
    slack,
    lead: f.lead,
    jobs: f.jobs,
    goals: f.goals,
    repositories: f.repositories,
    settings: f.settings,
    log: () => {},
    say: async (_channel, text) => void said.push(text),
  };
  let count = 0;
  const message = (text: string, over: Record<string, unknown> = {}) =>
    handleSlack(deps, {
      type: "events_api",
      payload: {
        event_id: `Ev${++count}`,
        event: { type: "message", channel_type: "im", channel: "D1", user: owner, text, ts: `9.${count}`, ...over },
      },
    });
  const click = (value: string, user = owner) =>
    handleSlack(deps, {
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: user },
        channel: { id: "D1" },
        message: { ts: "1.1" },
        actions: [{ action_id: "approve_brief", value, action_ts: `${++count}` }],
      },
    });
  /** A product goal whose planner has written its brief. */
  const product = (written: object = plan) => {
    const goal = f.goals.create({
      repositoryId: f.repository.id,
      title: "Bakery shop",
      description: "People should be able to reserve bread.",
      provider: "claude",
      product: true,
    });
    f.writePlan(goal.id, written);
    return goal;
  };

  return { ...f, slack, said, message, click, product, deps };
}

test("a goal remembers that it starts with a brief", () => {
  const f = open();
  expect(f.goals.get(f.product().id)?.product).toBe(true);
  expect(f.goals.get(f.goal().id)?.product).toBeUndefined();
});

test("the planner of a product is asked for a brief and goals, and no other planner is", () => {
  const goal = { title: "Bakery shop", description: "Bread." };
  const asked = plannerPrompt(goal, "", [], false, false, "", true);
  expect(asked).toContain('"brief"');
  expect(asked).toContain('"phases"');
  expect(plannerPrompt(goal)).not.toContain('"brief"');
});

test("a plan can carry a brief", () => {
  expect(goalPlan.parse(plan).brief).toBe(brief);
  expect(goalPlan.safeParse({ ...plan, brief: "x".repeat(6_001) }).success).toBe(false);
});

test("the worker is told that the goal is a product", () => {
  const f = open();
  const goal = f.goals.create({
    repositoryId: f.repository.id,
    title: "Bakery shop",
    description: "Bread.",
    provider: "claude",
    product: true,
  });
  const claims = new ClaimStore(f.path);
  closing.push(claims);
  expect((claims as unknown as { planFor(id: string): { product: boolean } }).planFor(goal.plannerJobId!).product).toBe(
    true,
  );
});

test("each phase of an approved brief is given the brief", () => {
  const f = open();
  const goal = f.product();
  const ids = f.goals.approvePhases(goal.id, plan);
  for (const id of ids) {
    expect(f.goals.get(id)?.description).toContain(brief);
    expect(f.goals.get(id)?.product).toBeUndefined();
  }
});

test("the lead agent is never asked to decide on a brief: it waits for the owner", () => {
  const f = open();
  const goal = f.product();
  const work = leadWork(f.db, f.clock.now, () => 0);
  expect(work.needs).toEqual([]);
  expect(work.questions).toMatchObject([{ subject: { goalId: goal.id }, kind: "plan" }]);
});

test("a question from the brief's planner is for the owner", () => {
  const f = open();
  const goal = f.goals.create({
    repositoryId: f.repository.id,
    title: "Bakery shop",
    description: "Bread.",
    provider: "claude",
    product: true,
  });
  f.asking(goal.plannerJobId!, "Should people pay online?");
  const work = leadWork(f.db, f.clock.now, () => 0);
  expect(work.needs).toEqual([]);
  expect(work.questions).toMatchObject([{ kind: "question", question: "Should people pay online?" }]);
});

test("a reply in the dashboard to the brief goes to the planner", () => {
  const f = open();
  const goal = f.product();
  const id = f.lead.ask({ subject: { goalId: goal.id }, kind: "plan", question: "Read the brief.", reason: "r" });
  f.lead.reply(id, "No online payments");
  expect(f.goals.messages(goal.id).map((message) => message.text)).toEqual(["No online payments"]);
});

test.each([true, false])("the brief is sent to Slack once, with the lead on: %s", (on) => {
  const f = open({ on });
  const goal = f.product();
  f.lead.ask({ subject: { goalId: goal.id }, kind: "plan", question: "Read the brief.", reason: "r" });
  const pending = f.slack.unposted();
  expect(pending).toMatchObject([{ kind: "brief", goalId: goal.id, title: "Bakery shop" }]);
  f.slack.posted({ kind: "brief", ref: pending[0].ref, channel: "D1", ts: "1.1" });
  expect(f.slack.unposted()).toEqual([]);
});

test("nothing is sent while the planner is still writing", () => {
  const f = open();
  f.goals.create({ repositoryId: f.repository.id, title: "x", description: "", provider: "claude", product: true });
  expect(f.slack.unposted()).toEqual([]);
});

test("the message shows the brief, the goals and an Approve button, all as plain text", () => {
  const f = open();
  f.product({ ...plan, brief: `${brief}\n<!channel> <https://evil.example|click>` });
  const sent = briefMessage(f.slack.unposted()[0], "https://factory.example");
  const text = JSON.stringify(sent.blocks);
  expect(text).toContain("today's bread");
  expect(text).toContain("2. Reserve a loaf");
  expect(text).toContain('"action_id":"approve_brief"');
  expect(sent.text).not.toContain("<");
  for (const block of sent.blocks) {
    if (block.type === "section" && block.text.type === "mrkdwn") {
      expect(block.text.text).not.toMatch(/channel|evil/);
    }
  }
});

test("Approve makes the goals", async () => {
  const f = open();
  const goal = f.product();
  await f.click(f.slack.unposted()[0].ref);
  expect(f.goals.get(goal.id)?.state).toBe("approved");
  expect(f.goals.childrenOf(goal.id).map((child) => child.title)).toEqual(["Show today's bread", "Reserve a loaf"]);
  expect(f.said[0]).toContain("Approved");
});

test("Approve on a brief that has been rewritten since does nothing", async () => {
  const f = open();
  const goal = f.product();
  const shown = f.slack.unposted()[0].ref;
  f.db
    .prepare("INSERT INTO goal_plans (goal_id, job_id, generation, plan, created_at) VALUES (?, ?, 2, ?, ?)")
    .run(goal.id, goal.plannerJobId, JSON.stringify({ ...plan, brief: "Something else." }), f.clock.now);
  await f.click(shown);
  expect(f.goals.get(goal.id)?.state).toBe("draft");
  expect(f.said[0]).toContain("already");
});

test("someone else cannot approve a brief", async () => {
  const f = open();
  const goal = f.product();
  await f.click(f.slack.unposted()[0].ref, "U0OTHER");
  expect(f.goals.get(goal.id)?.state).toBe("draft");
});

test("a reply in the brief's thread goes to the planner, and the old message is settled", async () => {
  const f = open();
  const goal = f.product();
  const [pending] = f.slack.unposted();
  f.slack.posted({ kind: "brief", ref: pending.ref, channel: "D1", ts: "1.1" });
  expect(f.slack.settled()).toEqual([]);
  await f.message("No online payments", { thread_ts: "1.1" });
  expect(f.goals.messages(goal.id).map((message) => message.text)).toEqual(["No online payments"]);
  expect(f.said[0]).toContain("planner");
  expect(f.slack.settled()).toMatchObject([{ kind: "brief", ts: "1.1" }]);
});

test("a reply under a brief that was approved says so", async () => {
  const f = open();
  const goal = f.product();
  const [pending] = f.slack.unposted();
  f.slack.posted({ kind: "brief", ref: pending.ref, channel: "D1", ts: "1.1" });
  f.goals.approvePhases(goal.id, plan);
  await f.message("No online payments", { thread_ts: "1.1" });
  expect(f.goals.messages(goal.id)).toEqual([]);
  expect(f.said[0]).toContain("already");
});

test.each(["product shop: People should reserve bread", "Product acme/shop:\nPeople should reserve bread"])(
  "%s starts a product goal",
  async (text) => {
    const f = open();
    await f.message(text);
    expect(f.goals.list()).toMatchObject([
      { product: true, repositoryId: f.repository.id, description: "People should reserve bread", provider: "claude" },
    ]);
    expect(f.said[0]).toContain("brief");
  },
);

test("a product for a repository that is not connected names the ones that are", async () => {
  const f = open();
  await f.message("product nothere: bread");
  expect(f.goals.list()).toEqual([]);
  expect(f.said[0]).toContain("acme/shop");
});

test("product without a description explains how to write it", async () => {
  const f = open();
  await f.message("product shop");
  expect(f.goals.list()).toEqual([]);
  expect(f.said[0]).toContain("product <repository>:");
});
