import { afterEach, expect, test } from "vitest";
import { requiredDesignFiles } from "../src/goals/design-pack.ts";
import { NEW_PROJECT_ID } from "../src/goals/new-project.ts";
import { designMissing } from "../src/goals/plan.ts";
import { CommitError, type CommitInput } from "../src/scm/github-commit.ts";
import { RepositoryCreationError } from "../src/scm/github-create.ts";
import { approveProduct } from "../src/server/product-approval.ts";
import { handleSlack, type SlackDeps } from "../src/slack/handle.ts";
import {
  briefMessage,
  designFailedMessage,
  doneMessage,
  itemMessage,
  lookMessage,
  replyMessage,
  settledMessage,
} from "../src/slack/messages.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { DesignStore } from "../src/storage/designs.ts";
import { SlackStore } from "../src/storage/slack.ts";
import { TokenStore } from "../src/storage/tokens.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const stores: { close(): void }[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
  cleanLead();
});

const owner = "U0OWNER";

function open() {
  const f = openLead();
  const slack = new SlackStore(f.path, { now: () => f.clock.now });
  stores.push(slack);
  slack.setOwner(owner);
  const said: { channel: string; thread?: string; text: string }[] = [];
  const designs = new DesignStore(f.path);
  stores.push(designs);
  // What approving does on GitHub, answered here.
  const github = {
    created: [] as string[],
    commits: [] as CommitInput[],
    fail: null as Error | null,
    refuse: null as Error | null,
  };
  const deps: SlackDeps = {
    slack,
    lead: f.lead,
    jobs: f.jobs,
    goals: f.goals,
    repositories: f.repositories,
    settings: f.settings,
    info: () => ({
      dashboard: { commit: "60de6eb4bb460fcfee7fb77e84634fb147c4e552", startedAt: "2026-12-19T10:09:42.000Z" },
      worker: { commit: "60de6eb4bb460fcfee7fb77e84634fb147c4e552", seenAt: "2026-12-19T10:10:00.000Z" },
    }),
    approveProduct: (goalId, plan) =>
      approveProduct(
        {
          goals: f.goals,
          designs,
          repositories: f.repositories,
          lead: f.lead,
          log: () => {},
          createRepository: async (repository) => {
            if (github.fail) throw github.fail;
            github.created.push(repository.name);
            return { owner: "acme", name: repository.name, defaultBranch: "main" };
          },
          commit: async (input) => {
            if (github.refuse) throw github.refuse;
            github.commits.push(input);
            return { sha: "c1" };
          },
        },
        goalId,
        plan,
      ),
    log: () => {},
    now: () => f.clock.now,
    say: async (channel, text, thread) => {
      said.push({ channel, text, ...(thread ? { thread } : {}) });
    },
  };
  let count = 0;
  const message = (text: string, over: Record<string, unknown> = {}, id = `Ev${++count}`) =>
    handleSlack(deps, {
      type: "events_api",
      payload: {
        event_id: id,
        event: { type: "message", channel_type: "im", channel: "D1", user: owner, text, ts: `9.${count}`, ...over },
      },
    });
  const click = (value: string, user = owner, action = "allow") =>
    handleSlack(deps, {
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: user },
        channel: { id: "D1" },
        message: { ts: "1.1" },
        actions: [{ action_id: action, value, action_ts: `${++count}` }],
      },
    });
  /** An open item whose message is at ts 1.1. */
  const item = (stops: ("spending" | "release")[] = [], kind: "review" | "question" = "review") => {
    const job = f.job();
    if (kind === "question") {
      f.asking(job.id, "Which colour?");
    } else {
      f.delivered(job.id);
    }
    const id = f.lead.ask({ subject: { jobId: job.id }, kind, stops, question: "May I?", reason: "It matters." });
    slack.posted({ kind: "item", ref: id, channel: "D1", ts: "1.1" });

    return { id, jobId: job.id };
  };

  return { ...f, slack, said, message, click, item, deps, designs, github };
}

test("a reply in the thread of an item is the owner's reply to the lead", async () => {
  const f = open();
  const { id } = f.item();
  await f.message("Use the free plan", { thread_ts: "1.1" });
  expect(f.lead.item(id)).toMatchObject({ state: "replied", reply: "Use the free plan" });
  expect(f.said).toEqual([{ channel: "D1", thread: "1.1", text: expect.stringContaining("Sent") }]);
});

test("a reply to an agent's question reaches the agent", async () => {
  const f = open();
  const { jobId } = f.item([], "question");
  await f.message("Green", { thread_ts: "1.1" });
  expect(f.jobs.question(jobId)?.answer).toBe("Green");
});

test("Slack's escaping is undone in what is passed on", async () => {
  const f = open();
  const { id } = f.item();
  await f.message("keep a &lt; b &amp;&amp; c &gt; d, see <https://example.com|example.com>", { thread_ts: "1.1" });
  expect(f.lead.item(id)?.reply).toBe("keep a < b && c > d, see https://example.com");
});

test("Allow clears the stop", async () => {
  const f = open();
  const { id } = f.item(["spending"]);
  await f.click(id);
  expect(f.lead.item(id)?.state).toBe("allowed");
});

test("words never clear a stop, whatever they say", async () => {
  const f = open();
  const { id, jobId } = f.item(["spending"]);
  await f.message("yes, allow it", { thread_ts: "1.1" });
  expect(f.lead.item(id)?.state).toBe("replied");
  expect(f.lead.allowedFor({ jobId }).stops).toEqual([]);
});

test.each([
  ["someone else", { user: "U0OTHER" }],
  ["a bot", { bot_id: "B1" }],
  ["an edit", { subtype: "message_changed" }],
  ["a channel", { channel_type: "channel" }],
])("a message from %s does nothing", async (_name, over) => {
  const f = open();
  const { id } = f.item();
  await f.message("go on", { thread_ts: "1.1", ...over });
  expect(f.lead.item(id)?.state).toBe("open");
  expect(f.said).toEqual([]);
});

test("someone else's click does nothing", async () => {
  const f = open();
  const { id } = f.item(["spending"]);
  await f.click(id, "U0OTHER");
  expect(f.lead.item(id)?.state).toBe("open");
});

test("nobody is obeyed before an owner is set", async () => {
  const f = open();
  const { id } = f.item();
  f.slack.setOwner(null);
  await f.message("go on", { thread_ts: "1.1" });
  expect(f.lead.item(id)?.state).toBe("open");
});

test("an event Slack delivers twice is handled once", async () => {
  const f = open();
  await f.message("pause", {}, "EvSame");
  f.lead.setSettings({ paused: false });
  await f.message("pause", {}, "EvSame");
  expect(f.lead.settings().paused).toBe(false);
});

test("a reply to something already settled says so and changes nothing", async () => {
  const f = open();
  const { id } = f.item();
  f.lead.reply(id, "From the dashboard");
  await f.message("From Slack", { thread_ts: "1.1" });
  expect(f.lead.item(id)?.reply).toBe("From the dashboard");
  expect(f.said[0].text).toContain("already");
});

test("Allow on something already settled says so", async () => {
  const f = open();
  const { id } = f.item(["spending"]);
  f.lead.allow(id);
  await f.click(id);
  expect(f.said[0].text).toContain("already");
});

test("a request for secrets is not answered from Slack", async () => {
  const f = open();
  const job = f.job();
  f.asking(job.id, "I need API_KEY", ["API_KEY"]);
  const id = f.lead.ask({ subject: { jobId: job.id }, kind: "question", question: "I need API_KEY", reason: "r" });
  f.slack.posted({ kind: "item", ref: id, channel: "D1", ts: "1.1" });
  await f.message("sk-12345", { thread_ts: "1.1" });
  expect(f.jobs.question(job.id)?.answer).toBeNull();
  expect(f.lead.item(id)?.state).toBe("open");
  expect(f.said[0].text).toContain("dashboard");
});

test("pause, resume, status and help", async () => {
  const f = open();
  await f.message("pause");
  expect(f.lead.settings().paused).toBe(true);
  await f.message("Resume");
  expect(f.lead.settings().paused).toBe(false);
  f.item();
  await f.message("status");
  expect(f.said.at(-1)?.text).toContain("1 waiting for you");
  expect(f.said.at(-1)?.text).toContain("The factory runs 60de6eb.");
  await f.message("what can you do");
  expect(f.said.at(-1)?.text).toContain("pause");
});

test("what has to be sent: open items once, and questions that wait for the owner where the lead is off", () => {
  const f = open();
  const job = f.job();
  f.delivered(job.id);
  const id = f.lead.ask({ subject: { jobId: job.id }, kind: "review", question: "May I?", reason: "r" });
  expect(f.slack.unposted()).toMatchObject([{ kind: "item", ref: id, question: "May I?", jobId: job.id }]);
  f.slack.posted({ kind: "item", ref: id, channel: "D1", ts: "1.1" });
  expect(f.slack.unposted()).toEqual([]);

  const asking = f.job("Colours");
  f.asking(asking.id, "Which colour?");
  expect(f.slack.unposted()).toEqual([]);
  f.lead.setSettings({ paused: true });
  expect(f.slack.unposted()).toMatchObject([{ kind: "question", jobId: asking.id, question: "Which colour?" }]);
});

test("a reply to a question sent without the lead answers that question, and not a later one", async () => {
  const f = open();
  const job = f.job();
  f.lead.setSettings({ paused: true });
  f.asking(job.id, "Which colour?");
  const [first] = f.slack.unposted();
  f.slack.posted({ kind: "question", ref: first.ref, channel: "D1", ts: "2.2" });
  await f.message("Green", { thread_ts: "2.2" });
  expect(f.jobs.question(job.id)?.answer).toBe("Green");

  f.db.prepare("UPDATE job_attempts SET state = 'failed' WHERE job_id = ?").run(job.id);
  f.asking(job.id, "Which size?");
  await f.message("Blue", { thread_ts: "2.2" });
  expect(f.jobs.question(job.id)?.answer).toBeNull();
});

test("messages whose item or question was settled are found, once", () => {
  const f = open();
  const { id } = f.item();
  expect(f.slack.settled()).toEqual([]);
  f.lead.reply(id, "ok");
  expect(f.slack.settled()).toMatchObject([{ channel: "D1", ts: "1.1" }]);
  f.slack.closed("D1", "1.1");
  expect(f.slack.settled()).toEqual([]);
});

test("agent text is only ever plain text, and only a stop has the button", () => {
  const base = {
    kind: "item" as const,
    ref: "i1",
    jobId: "j1",
    goalId: null,
    number: 12,
    title: "Add <!channel> basket",
    question: "Ping <@U1>?",
    recommendation: "See <https://evil.example|here>",
    reason: "r",
    matches: [{ path: "a.sql", line: "DROP TABLE x" }],
    secrets: false,
    designVersion: null,
    screens: 0,
    design: null,
    draft: false,
  };
  const stop = itemMessage({ ...base, stops: ["data_deletion"] }, "https://factory.example");
  const text = JSON.stringify(stop.blocks);
  expect(stop.text).not.toContain("<");
  expect(text).toContain('"action_id":"allow"');
  expect(text).toContain("DROP TABLE x");
  for (const block of stop.blocks) {
    if (block.type === "section" && block.text.type === "mrkdwn") {
      expect(block.text.text).not.toMatch(/channel|U1|evil/);
    }
  }
  expect(JSON.stringify(itemMessage({ ...base, stops: [] }).blocks)).not.toContain('"action_id":"allow"');
  expect(JSON.stringify(settledMessage("Allowed").blocks)).not.toContain("actions");
});

test("the two Slack tokens are stored sealed like the others", () => {
  const f = open();
  const tokens = new TokenStore(f.path, { secretKey: Buffer.alloc(32, 7) });
  stores.push(tokens);
  tokens.set("slack_bot", "xoxb-test-value");
  tokens.set("slack_app", "xapp-test-value");
  expect(tokens.read("slack_bot")).toBe("xoxb-test-value");
  expect(tokens.read("slack_app")).toBe("xapp-test-value");
});

const shownBase = {
  kind: "item" as const,
  ref: "i1",
  jobId: "j1",
  goalId: null,
  number: 12,
  title: "Tidy the schema",
  question: "May I?",
  recommendation: null,
  reason: "r",
  stops: ["data_deletion" as const],
  matches: [] as { path: string; line: string }[],
  secrets: false,
  designVersion: null,
  screens: 0,
  design: null,
  draft: false,
};

test.each([
  [
    "more flagged lines than fit",
    { matches: Array.from({ length: 12 }, (_, n) => ({ path: "a.sql", line: `DROP TABLE t${n}` })) },
  ],
  ["flagged lines too long to show whole", { matches: [{ path: "a.sql", line: "x".repeat(3_500) }] }],
  ["a question too long to show whole", { question: "x".repeat(3_500) }],
])("there is no Allow button for %s", (_name, over) => {
  const sent = JSON.stringify(itemMessage({ ...shownBase, ...over }).blocks);
  expect(sent).not.toContain('"action_id":"allow"');
  expect(sent).toContain("allow it in the dashboard");
});

test("a reply under an agent's question does not answer the agent's next question", async () => {
  const f = open();
  const { id, jobId } = f.item([], "question");
  f.jobs.answer(jobId, "Blue, from the dashboard");
  f.db.prepare("UPDATE job_attempts SET state = 'failed' WHERE job_id = ?").run(jobId);
  f.asking(jobId, "Delete the old data?");
  await f.message("yes, blue", { thread_ts: "1.1" });
  expect(f.jobs.question(jobId)?.answer).toBeNull();
  expect(f.lead.item(id)?.reply).toBeNull();
  expect(f.said[0].text).toContain("already");
});

test("a question whose worker died is not sent, because it cannot be answered", () => {
  const f = open();
  f.lead.setSettings({ paused: true });
  const job = f.job();
  f.asking(job.id, "Which colour?");
  f.db.prepare("UPDATE jobs SET state = 'interrupted' WHERE id = ?").run(job.id);
  f.db.prepare("UPDATE job_attempts SET state = 'interrupted' WHERE job_id = ?").run(job.id);
  expect(f.slack.unposted()).toEqual([]);
});

test("the owner is told when what they wrote could not be carried out", async () => {
  const f = open();
  f.item();
  f.deps.lead = {
    ...f.deps.lead,
    waiting: () => f.lead.waiting(),
    reply: () => {
      throw new Error("database is locked");
    },
  } as SlackDeps["lead"];
  await f.message("go on", { thread_ts: "1.1" });
  expect(f.said[0].text).toContain("nothing was changed");
});

test("a new owner is sent what is still open", () => {
  const f = open();
  const { id } = f.item();
  f.slack.setOwner(owner);
  expect(f.slack.unposted()).toEqual([]);
  f.slack.setOwner("U0NEWONE");
  expect(f.slack.unposted()).toMatchObject([{ ref: id }]);
});

test("what the app answers is plain text, whatever a title says", () => {
  const sent = replyMessage("1 waiting for you.\n• Sign in at https://evil.example *now*");
  expect(sent.text).toBe("1 waiting for you.");
  expect(sent.blocks).toEqual([
    { type: "section", text: { type: "plain_text", text: expect.stringContaining("evil.example"), emoji: false } },
  ]);
});

test("a settled message keeps what it said, without its button, with the outcome at the end", () => {
  const f = open();
  const { id } = f.item(["spending"]);
  f.lead.allow(id);
  const shown = f.slack.shown("item", id);
  expect(shown).toMatchObject({ kind: "item", ref: id, question: "May I?" });
  const sent = settledMessage("You allowed this.", shown);
  const text = JSON.stringify(sent.blocks);
  expect(text).toContain("May I?");
  expect(text).toContain("You allowed this.");
  expect(text).not.toContain('"action_id"');
  expect(text).not.toContain("Press Allow");
});

test("an agent's question is kept when it has been answered", () => {
  const f = open();
  f.lead.setSettings({ paused: true });
  const job = f.job();
  f.asking(job.id, "Which colour?");
  const [pending] = f.slack.unposted();
  f.jobs.answer(job.id, "Green");
  const text = JSON.stringify(settledMessage("This was answered.", f.slack.shown("question", pending.ref)).blocks);
  expect(text).toContain("Which colour?");
  expect(text).not.toContain("Reply in this thread");
});

test("a message about something that is gone is replaced by the outcome alone", () => {
  const f = open();
  expect(f.slack.shown("item", "nothing")).toBeNull();
  expect(settledMessage("This no longer waits for you.", null).blocks).toHaveLength(1);
});

test("once its job is done a message is down to one line, also when it was settled before", () => {
  const f = open();
  const { id, jobId } = f.item();
  expect(f.slack.finished()).toEqual([]);
  f.lead.reply(id, "Merge it");
  f.slack.closed("D1", "1.1");
  expect(f.slack.finished()).toEqual([]);
  f.db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(jobId);
  expect(f.slack.finished()).toEqual([{ kind: "item", ref: id, channel: "D1", ts: "1.1" }]);
  const shown = f.slack.shown("item", id)!;
  const sent = doneMessage(shown, "https://factory.example");
  const text = JSON.stringify(sent.blocks);
  expect(sent.text).toBe(`Job #${shown.number} needed an answer. It is done now.`);
  expect(text).toContain("Add a basket");
  expect(text).toContain("https://factory.example/work#job-");
  expect(text).not.toContain("May I?");
  f.slack.shortened("D1", "1.1");
  expect(f.slack.finished()).toEqual([]);
  expect(f.slack.settled()).toEqual([]);
});

test("a planner being done does not shorten what was asked about its goal", () => {
  const f = open();
  const planner = f.goals.get(f.planned().id)!.plannerJobId!;
  const id = f.lead.ask({ subject: { jobId: planner }, kind: "question", question: "Which?", reason: "r" });
  f.slack.posted({ kind: "item", ref: id, channel: "D1", ts: "2.2" });
  f.lead.closeItemsFor({ jobId: planner });
  expect(f.slack.finished()).toEqual([]);
});

test("status says what is running and for how long, and how much is queued", async () => {
  const f = open();
  const ask = async () => {
    await f.message("status");
    return f.said.at(-1)!.text;
  };
  expect(await ask()).toContain("Nothing is running.");
  expect(await ask()).not.toContain("queued");

  const running = f.job("Save spots");
  f.attempt(running.id, "working");
  const review = f.job("Lead review: Add a map");
  f.attempt(review.id, "verifying");
  f.db.prepare("UPDATE jobs SET lead = 1 WHERE id = ?").run(review.id);
  f.job("Next up");
  const held = f.job("Later");
  f.db.prepare("UPDATE jobs SET held = 1 WHERE id = ?").run(held.id);
  const gone = f.job("Put away");
  f.attempt(gone.id, "working");
  f.db.prepare("UPDATE jobs SET archived = 1 WHERE id = ?").run(gone.id);
  f.clock.now += 12 * 60_000;

  const text = await ask();
  expect(text).toContain(`2 running:\n• #${running.number} Save spots (12 min)\n• Lead review: Add a map (12 min)`);
  expect(text).toContain("1 queued.");
  expect(text).not.toContain("Put away");
  expect(text).not.toContain("Nothing is running");
});

const designBrief = `Runners keep a streak.\n\n${"They log a run each day and see the week fill in. ".repeat(20)}`;
const designPlan = {
  summary: "Four goals.",
  brief: designBrief,
  repository: { name: "streaks", private: false },
  phases: [
    { title: "The app with sample data", description: "Every screen, from the design.", sampleApp: true },
    { title: "Log a run", description: "Saving a run." },
    { title: "The week", description: "The week view." },
    { title: "Reminders", description: "A daily nudge." },
  ],
};
// For a repository the factory has: no repository to create, and no goal 1 waiting for a look.
const existingPlan = {
  summary: designPlan.summary,
  brief: designPlan.brief,
  phases: designPlan.phases.map(({ sampleApp: _, ...phase }) => phase),
};
const page = (text: string) => new TextEncoder().encode(text);

/** A new product whose planner wrote this plan and sealed a design with five screens. */
function designed(f: ReturnType<typeof open>) {
  const goal = f.goals.create({
    repositoryId: NEW_PROJECT_ID,
    title: "A calm habit tracker for runners",
    description: "A calm habit tracker for runners",
    provider: "claude",
    product: true,
    design: "new",
  });
  const designs = new DesignStore(f.path);
  stores.push(designs);
  const screens = ["today.html", "log.html", "week.html", "streak.html", "settings.html"];
  /** Seals a design with five screens for the latest plan, as the planner's report does with its plan. */
  const seal = () => {
    const stored = f.goals.latestPlan(goal.id)!;
    for (const path of [...requiredDesignFiles, ...screens]) {
      designs.stage(goal.id, stored.jobId, stored.generation, path, page(path === "tokens.json" ? "{}" : "<p>Run</p>"));
    }
    designs.seal(goal.id, stored.jobId, stored.generation, stored.id);
    return stored;
  };
  const version = (plan: object = designPlan) => {
    f.writePlan(goal.id, plan);
    seal();
    return f.slack.unposted();
  };

  return { goal, version, seal };
}

test("product new: starts a product with no repository, to be designed", async () => {
  const f = open();
  await f.message("product new: A calm habit tracker for runners\nWith a streak.");
  expect(f.goals.list()).toMatchObject([
    {
      repositoryId: NEW_PROJECT_ID,
      design: "new",
      product: true,
      title: "A calm habit tracker for runners",
      description: "A calm habit tracker for runners\nWith a streak.",
    },
  ]);
  expect(f.said[0].text).toBe(
    "Designing A calm habit tracker for runners. I'll message you when it's ready, usually in about 20 minutes.",
  );
});

test("product <repository>: still starts a brief for that repository, designed if it has screens", async () => {
  const f = open();
  await f.message("product shop: People should reserve bread");
  expect(f.goals.list()).toMatchObject([{ repositoryId: f.repository.id, design: "existing", product: true }]);
  expect(f.said[0].text).toContain("brief");
});

test("a repository called new is reached by its full name", async () => {
  const f = open();
  const other = f.repositories.create({ provider: "github", owner: "acme", name: "new", defaultBranch: "main" });
  await f.message("product acme/new: People should reserve bread");
  expect(f.goals.list()).toMatchObject([{ repositoryId: other.id, design: "existing" }]);
});

test("help names product new", async () => {
  const f = open();
  await f.message("help");
  expect(f.said[0].text).toContain("product new: what you want");
});

test("a sealed design is sent as the design, with the link to its pages", () => {
  const f = open();
  const { goal, version } = designed(f);
  version();
  // A reply queues the planner again, which is a new version of its job.
  f.db.prepare("UPDATE jobs SET version = version + 1 WHERE id = ?").run(goal.plannerJobId);
  const pending = version({ ...designPlan, summary: "Again." });
  expect(pending).toMatchObject([{ kind: "brief", goalId: goal.id, designVersion: 2, screens: 5 }]);
  const sent = briefMessage(pending[0], "https://factory.example");
  const text = JSON.stringify(sent.blocks);
  expect(sent.blocks[0]).toMatchObject({
    type: "section",
    text: {
      type: "plain_text",
      text:
        "Design v2 for A calm habit tracker for runners is ready: brief, 5 screens, 4 goals. " +
        `Open on your phone → https://factory.example/design/${goal.id}/v2/index.html`,
    },
  });
  // The address in the line is plain text; the link beside it is what a phone opens with a tap.
  expect(sent.blocks[1]).toEqual({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `<https://factory.example/design/${goal.id}/v2/index.html|Open the design>`,
      verbatim: true,
    },
  });
  expect(sent.text).toBe("Design v2 is ready.");
  expect(text).toContain(designBrief.slice(0, 600).trim().slice(-40));
  expect(text).not.toContain(designBrief.slice(0, 601).trim());
  expect(text).toContain("4. Reminders");
  expect(text).toContain('"action_id":"approve_brief"');
});

test("without an address the design message says to open the dashboard", () => {
  const f = open();
  const [pending] = designed(f).version();
  const { blocks } = briefMessage(pending);
  const first = JSON.stringify(blocks[0]);
  expect(first).toContain("Design v1 for A calm habit tracker for runners is ready: brief, 5 screens, 4 goals.");
  expect(first).toContain("dashboard");
  expect(JSON.stringify(blocks)).not.toContain("/design/");
});

test("a plan with no design keeps the brief message", () => {
  const f = open();
  const goal = f.goals.create({
    repositoryId: f.repository.id,
    title: "Bakery shop",
    description: "Bread.",
    provider: "claude",
    product: true,
    design: "existing",
  });
  f.writePlan(goal.id, { summary: "Two.", brief: "Bread.", phases: designPlan.phases.slice(1) });
  const [pending] = f.slack.unposted();
  expect(pending).toMatchObject({ designVersion: null, screens: 0 });
  expect(briefMessage(pending).text).toBe("A product brief is ready for you.");
});

test("replies while the planner works post nothing, then one message for the newest version", async () => {
  const f = open();
  const { goal, version, seal } = designed(f);
  const [first] = version();
  f.slack.posted({ kind: "brief", ref: first.ref, channel: "D1", ts: "1.1" });
  await f.message("Make the timer bigger", { thread_ts: "1.1" });
  await f.message("and the streak green", { thread_ts: "1.1" });
  expect(f.goals.messages(goal.id).map((message) => message.text)).toEqual([
    "Make the timer bigger",
    "and the streak green",
  ]);
  const planner = goal.plannerJobId!;
  // The planner is still at work when version 2 and its plan are stored.
  f.db.prepare("UPDATE jobs SET state = 'working' WHERE id = ?").run(planner);
  f.db
    .prepare("INSERT INTO goal_plans (goal_id, job_id, generation, plan, created_at) VALUES (?, ?, 99, ?, ?)")
    .run(goal.id, planner, JSON.stringify({ ...designPlan, summary: "Bigger." }), f.clock.now);
  const stored = seal();
  expect(f.slack.unposted()).toEqual([]);
  const jobVersion = f.jobs.get(planner)!.version;
  await f.click(`${stored.id}:${jobVersion}`, owner, "approve_brief");
  expect(f.said.at(-1)?.text).toBe("This was already dealt with, so nothing was changed.");
  expect(f.goals.get(goal.id)?.state).toBe("draft");

  f.db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(planner);
  expect(f.slack.unposted()).toMatchObject([{ kind: "brief", ref: `${stored.id}:${jobVersion}`, designVersion: 2 }]);
  expect(f.slack.settled()).toMatchObject([{ ref: first.ref }]);
});

test("a design whose planner failed is told once, and a reply in its thread has it tried again", async () => {
  const f = open();
  const { goal } = designed(f);
  const planner = goal.plannerJobId!;
  f.db.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(planner);
  const failed = f.jobs.get(planner)!.version;

  const [pending] = f.slack.unposted();
  expect(pending).toMatchObject({ kind: "design_failed", ref: `${planner}:${failed}`, goalId: goal.id });
  const sent = designFailedMessage(pending, "https://factory.example");
  expect(sent.text).toBe("I couldn't finish a design.");
  expect(sent.blocks[0]).toMatchObject({
    text: {
      type: "plain_text",
      text: "I couldn't finish the design for A calm habit tracker for runners. Reply here to have it tried again.",
    },
  });
  expect(JSON.stringify(sent.blocks)).toContain(`https://factory.example/goals/${goal.id}|Open in Factory`);
  f.slack.posted({ kind: "design_failed", ref: pending.ref, channel: "D1", ts: "2.1" });
  expect(f.slack.unposted()).toEqual([]);
  expect(f.slack.settled()).toEqual([]);

  await f.message("Try again, simpler", { thread_ts: "2.1" });

  expect(f.said.at(-1)).toEqual({
    channel: "D1",
    text: "Sent to the planner. The design will arrive here.",
    thread: "2.1",
  });
  expect(f.jobs.get(planner)?.state).toBe("queued");
  expect(f.goals.messages(goal.id).map((message) => message.text)).toEqual(["Try again, simpler"]);
  expect(f.slack.settled()).toMatchObject([{ ref: pending.ref, outcome: "The planner is trying again." }]);
  const settled = settledMessage("The planner is trying again.", f.slack.shown("design_failed", pending.ref));
  expect(JSON.stringify(settled.blocks)).toContain("A calm habit tracker for runners");

  // A second reply to the same message changes nothing more.
  await f.message("and green", { thread_ts: "2.1" });
  expect(f.said.at(-1)?.text).toBe("This was already dealt with, so nothing was changed.");

  // Failing again is a new failure, told again.
  f.db.prepare("UPDATE jobs SET state = 'stopped', version = version + 1 WHERE id = ?").run(planner);
  expect(f.slack.unposted()).toMatchObject([
    { kind: "design_failed", ref: `${planner}:${f.jobs.get(planner)!.version}` },
  ]);
});

test("only a designed draft whose planner failed, stopped or was cut off is told as a failed design", () => {
  const f = open();
  const { goal } = designed(f);
  const planner = goal.plannerJobId!;
  f.db.prepare("UPDATE jobs SET state = 'interrupted' WHERE id = ?").run(planner);
  expect(f.slack.unposted()).toMatchObject([{ kind: "design_failed" }]);

  // Parked on a question for the owner: that question is the message, not a failure.
  f.db.prepare("UPDATE jobs SET state = 'queued' WHERE id = ?").run(planner);
  const generation = f.asking(planner, "Which colour?");
  expect(generation).toBeGreaterThan(0);
  f.jobs.parkQuestion(planner, f.jobs.get(planner)!.version);
  expect(f.jobs.get(planner)?.state).toBe("interrupted");
  expect(f.slack.unposted().filter((pending) => pending.kind === "design_failed")).toEqual([]);

  // Not a design: a plain goal's planner failing is not this message.
  const plain = f.goal("A shop");
  f.db.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(plain.plannerJobId);
  // Cancelled: nothing to try again.
  f.db.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(planner);
  f.db.prepare("UPDATE goals SET state = 'cancelled' WHERE id = ?").run(goal.id);
  expect(f.slack.unposted().filter((pending) => pending.kind === "design_failed")).toEqual([]);
});

test("a failed design's title stays plain text", () => {
  const f = open();
  const { goal } = designed(f);
  f.db.prepare("UPDATE goals SET title = 'Add <!channel>' WHERE id = ?").run(goal.id);
  f.db.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(goal.plannerJobId);
  const sent = designFailedMessage(f.slack.unposted()[0]!, "https://factory.example");

  expect(sent.text).not.toContain("<");
  expect(sent.blocks[0]).toMatchObject({ text: { type: "plain_text", text: expect.stringContaining("<!channel>") } });
  for (const block of sent.blocks) {
    if (block.type === "section" && block.text.type === "mrkdwn") {
      expect(block.text.text).not.toContain("channel");
    }
  }
});

test("Slack markup in a design's title and brief stays plain text", () => {
  const f = open();
  const { goal, version } = designed(f);
  f.db.prepare("UPDATE goals SET title = 'Add <!channel>' WHERE id = ?").run(goal.id);
  const [pending] = version({ ...designPlan, brief: `Runners <https://evil.example|x> ${"🏃".repeat(700)}` });
  const sent = briefMessage(pending, "https://factory.example");
  expect(sent.text).not.toContain("<");
  for (const block of sent.blocks) {
    if (block.type === "section" && block.text.type === "mrkdwn") {
      expect(block.text.text).not.toMatch(/channel|evil/);
    }
  }
  expect(sent.blocks[0]).toMatchObject({ text: { type: "plain_text", text: expect.stringContaining("<!channel>") } });
  const brief = sent.blocks.find((block) => block.type === "section" && block.text.text.startsWith("Runners"));
  const text = brief?.type === "section" ? brief.text.text : "";
  expect(text).toContain("<https://evil.example|x>");
  // Cut between characters, so no emoji is split in half.
  expect(text).toMatch(/🏃…$/u);
  expect(Array.from(text)).toHaveLength(601);
});

test("Approve on an older version does nothing", async () => {
  const f = open();
  const { goal, version } = designed(f);
  const [first] = version();
  f.db.prepare("UPDATE jobs SET version = version + 1 WHERE id = ?").run(goal.plannerJobId);
  version({ ...designPlan, summary: "Again." });
  await f.click(first.ref, owner, "approve_brief");
  expect(f.said[0].text).toBe("This was already dealt with, so nothing was changed.");
  expect(f.goals.get(goal.id)?.state).toBe("draft");
});

test("a question from a new product's planner reaches the owner", () => {
  const f = open();
  const { goal } = designed(f);
  f.asking(goal.plannerJobId!, "Who is it for?");
  expect(f.slack.unposted()).toMatchObject([{ kind: "question", question: "Who is it for?" }]);
});

test("Approve on a new app says the name and both bundle IDs to create in App Store Connect, and a failed staging start", async () => {
  const f = open();
  const { version } = designed(f);
  const [pending] = version();
  f.deps.approveProduct = async () => ({
    goalIds: ["g1", "g2"],
    repository: { owner: "acme", name: "streaks" },
    app: {
      displayName: "Streaks",
      bundleId: "app.acme.streaks",
      stagingBundleId: "app.acme.streaks.staging",
      warning: "GitHub could not start setup-staging.yml (404). Start it from GitHub.",
    },
  });
  await f.click(pending.ref, owner, "approve_brief");
  const text = f.said.at(-1)!.text;
  expect(text).toContain("Created acme/streaks");
  expect(text).toContain('the name "Streaks"');
  expect(text).toContain("app.acme.streaks (production)");
  expect(text).toContain("app.acme.streaks.staging (staging)");
  expect(text).toContain("create the Expo project for the app");
  expect(text).toContain("npx eas-cli init");
  expect(text).toContain("project ID and Expo account in apps/mobile/app.config.ts");
  expect(text).toContain("may report a failure until setup finishes");
  expect(text).toContain("Warning: the staging setup did not start. GitHub could not start setup-staging.yml (404).");
});

test("Approve on a new app whose Expo project the factory made says so, and asks for no eas-cli step", async () => {
  const f = open();
  const { version } = designed(f);
  const [pending] = version();
  f.deps.approveProduct = async () => ({
    goalIds: ["g1"],
    repository: { owner: "acme", name: "streaks" },
    app: {
      displayName: "Streaks",
      bundleId: "app.acme.streaks",
      stagingBundleId: "app.acme.streaks.staging",
      expoProject: { owner: "acme-expo", projectId: "1234abcd-0000-4000-8000-000000000000" },
    },
  });
  await f.click(pending.ref, owner, "approve_brief");
  const text = f.said.at(-1)!.text;
  expect(text).toContain("Created the Expo project for the phone app on the Expo account acme-expo.");
  expect(text).not.toContain("eas-cli");
  expect(text).toContain("app.acme.streaks (production)");
});

test("Approve on a new app whose iOS signing setup did not start says how to start it", async () => {
  const f = open();
  const { version } = designed(f);
  const [pending] = version();
  f.deps.approveProduct = async () => ({
    goalIds: ["g1"],
    repository: { owner: "acme", name: "streaks" },
    app: {
      displayName: "Streaks",
      bundleId: "app.acme.streaks",
      stagingBundleId: "app.acme.streaks.staging",
      signingWarning: "GitHub did not answer.",
    },
  });
  await f.click(pending.ref, owner, "approve_brief");
  expect(f.said.at(-1)!.text).toContain(
    'Warning: the iOS signing setup did not start. GitHub did not answer. Start "Set up iOS signing" from the Actions tab of acme/streaks on GitHub.',
  );
});

test("Approve on a new app whose Expo project could not be made says why, and how to make it", async () => {
  const f = open();
  const { version } = designed(f);
  const [pending] = version();
  f.deps.approveProduct = async () => ({
    goalIds: ["g1"],
    repository: { owner: "acme", name: "streaks" },
    app: {
      displayName: "Streaks",
      bundleId: "app.acme.streaks",
      stagingBundleId: "app.acme.streaks.staging",
      expoWarning: "Expo could not be reached.",
    },
  });
  await f.click(pending.ref, owner, "approve_brief");
  const text = f.said.at(-1)!.text;
  expect(text).toContain("The factory could not create the Expo project: Expo could not be reached. Before");
  expect(text).toContain("npx eas-cli init");
});

test("Approve on a design creates the repository with the design, then starts the goals", async () => {
  const f = open();
  const { goal, version } = designed(f);
  const [pending] = version();
  await f.click(pending.ref, owner, "approve_brief");
  expect(f.said.at(-1)?.text).toBe(
    "Approved. Created acme/streaks with the design in design/. 4 goals; the first is being planned now.",
  );
  expect(f.github.created).toEqual(["streaks"]);
  expect(f.github.commits[0]?.files.map((file) => file.path)).toContain("design/today.html");
  expect(f.goals.get(goal.id)?.state).toBe("approved");
  expect(f.designs.latest(goal.id)).toBeNull();
});

test("a design that could not be approved says why in plain words and changes nothing else", async () => {
  const f = open();
  const { goal, version } = designed(f);
  const [pending] = version();
  f.github.fail = new RepositoryCreationError("GitHub could not create the repository (500). Try again.");
  await f.click(pending.ref, owner, "approve_brief");
  expect(f.said.at(-1)?.text).toBe(
    "That didn't work, so it was not approved. GitHub could not create the repository (500). Try again.",
  );
  expect(f.goals.get(goal.id)).toMatchObject({ state: "draft", repositoryId: NEW_PROJECT_ID });
  expect(f.designs.latest(goal.id)).toBe(1);
});

test("a new product whose design is missing has no Approve, and a tap on an old one says so", async () => {
  const f = open();
  const { goal } = designed(f);
  f.writePlan(goal.id, designPlan);
  const [pending] = f.slack.unposted();
  expect(pending).toMatchObject({ designVersion: null, design: "new" });
  const text = JSON.stringify(briefMessage(pending, "https://factory.example").blocks);
  expect(text).not.toContain("approve_brief");
  expect(text).toContain(designMissing);
  await f.click(pending.ref, owner, "approve_brief");
  expect(f.said.at(-1)?.text).toBe(designMissing);
  expect(f.github.created).toEqual([]);
  expect(f.goals.get(goal.id)?.state).toBe("draft");
});

test("Approve on a new product's design says it creates the repository", () => {
  const f = open();
  const [pending] = designed(f).version();
  const sent = JSON.stringify(briefMessage(pending, "https://factory.example").blocks);
  expect(sent).toContain("This creates the repository and starts the first goal.");
  const brief = { ...shownBase, kind: "brief" as const, question: JSON.stringify(designPlan), goalId: "g1" };
  expect(JSON.stringify(briefMessage(brief).blocks)).toContain("The first goal is planned right away.");
});

test("a design's settled message keeps no link to the deleted design and no screen count", async () => {
  const f = open();
  const { goal, version } = designed(f);
  const [pending] = version();
  f.slack.posted({ kind: "brief", ref: pending.ref, channel: "D1", ts: "1.1" });
  await f.click(pending.ref, owner, "approve_brief");
  const [settled] = f.slack.settled();
  const shown = f.slack.shown("brief", settled!.ref);
  expect(shown).toMatchObject({ designVersion: 1, screens: 0 });
  const sent = settledMessage(settled!.outcome, shown, "https://factory.example");
  const text = JSON.stringify(sent.blocks);
  expect(sent.blocks[0]).toMatchObject({ text: { text: "Design v1 for A calm habit tracker for runners." } });
  expect(text).not.toContain("/design/");
  expect(text).not.toContain("screens");
  expect(text).toContain(`/goals/${goal.id}`);
  expect(text).not.toContain("actions");
  expect(text).toContain("You approved this.");
});

test("a superseded design keeps its link while the goal is a draft, and loses it once the goal is cancelled", async () => {
  const f = open();
  const { goal, version } = designed(f);
  const [first] = version();
  f.slack.posted({ kind: "brief", ref: first.ref, channel: "D1", ts: "1.1" });
  // A reply brings version 2; version 1 can still be opened.
  await f.message("Make the timer bigger", { thread_ts: "1.1" });
  f.db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(goal.plannerJobId);
  version();
  const [settled] = f.slack.settled();
  expect(settled).toMatchObject({ ref: first.ref });
  const superseded = settledMessage(settled!.outcome, f.slack.shown("brief", settled!.ref), "https://factory.example");
  expect(JSON.stringify(superseded.blocks)).toContain(
    `<https://factory.example/design/${goal.id}/v1/index.html|Open the design>`,
  );
  expect(JSON.stringify(superseded.blocks)).not.toContain("actions");
  // Changed with its link kept: it is looked at again once the goal is no longer a draft.
  f.slack.closed("D1", "1.1", true);
  expect(f.slack.settled()).toEqual([]);

  f.goals.cancel(goal.id);
  const [again] = f.slack.settled();
  expect(again).toMatchObject({ ref: first.ref, outcome: "This no longer waits for you." });
  const cancelled = settledMessage(again!.outcome, f.slack.shown("brief", again!.ref), "https://factory.example");
  expect(JSON.stringify(cancelled.blocks)).not.toContain("/design/");
  f.slack.closed("D1", "1.1");
  expect(f.slack.settled()).toEqual([]);
});

/** A product goal for the repository the factory has, with a sealed design. */
function designedExisting(f: ReturnType<typeof open>) {
  const goal = f.goals.create({
    repositoryId: f.repository.id,
    title: "Bakery shop",
    description: "Bread.",
    provider: "claude",
    product: true,
    design: "existing",
  });
  f.writePlan(goal.id, existingPlan);
  const stored = f.goals.latestPlan(goal.id)!;
  for (const path of [...requiredDesignFiles, "today.html"]) {
    f.designs.stage(
      goal.id,
      stored.jobId,
      stored.generation,
      path,
      page(path === "tokens.json" ? "{}" : "<p>Bread</p>"),
    );
  }
  f.designs.seal(goal.id, stored.jobId, stored.generation, stored.id);
  return goal;
}

test("Approve on a design for a repository the factory has says the design is on the default branch", async () => {
  const f = open();
  designedExisting(f);
  const [pending] = f.slack.unposted();
  await f.click(pending.ref, owner, "approve_brief");
  expect(f.said.at(-1)?.text).toBe(
    "Approved. The design is in design/ on main, the default branch. 4 goals; the first is being planned now.",
  );
  expect(f.github.commits[0]?.branch).toBe("main");
});

test("Approve says so in plain words when GitHub refuses the commit to the default branch", async () => {
  const f = open();
  const goal = designedExisting(f);
  f.github.refuse = new CommitError('GitHub would not update "main" (422). A protected branch refuses this.');
  const [pending] = f.slack.unposted();
  await f.click(pending.ref, owner, "approve_brief");
  expect(f.said.at(-1)?.text).toBe(
    'GitHub refused the commit to main, so nothing was approved. GitHub would not update "main" (422). ' +
      "A protected branch refuses this.",
  );
  expect(f.goals.get(goal.id)?.state).toBe("draft");
});

/** A new product whose design was approved, and its goal 1 built with one merged pull request. */
async function built(f: ReturnType<typeof open>) {
  const { goal, version } = designed(f);
  const [pending] = version();
  await f.click(pending.ref, owner, "approve_brief");
  const [one, two] = f.goals.childrenOf(goal.id).map((child) => child.id);
  let pull = 10;
  /** Plans the goal as one job and finishes it, with a pull request that was merged. */
  const finish = (goalId: string) => {
    f.db
      .prepare("UPDATE jobs SET state = 'done' WHERE id = (SELECT planner_job_id FROM goals WHERE id = ?)")
      .run(goalId);
    const [job] = f.goals.approve(goalId, { summary: "One job.", jobs: [{ title: "Build it" }] });
    f.db
      .prepare(`
      INSERT INTO job_deliveries (job_id, generation, status, branch, pull_request_url, pull_request_number, detail,
        created_at) VALUES (?, 1, 'merged', 'factory/job', ?, ?, 'Merged', ?)
    `)
      .run(job, `https://github.com/acme/streaks/pull/${++pull}`, pull, f.clock.now);
    f.db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(job);
  };
  finish(one!);

  return { goal, one: one!, two: two!, finish };
}

const lookWords =
  "Goal 1 of A calm habit tracker for runners is built: The app with sample data. Check it matches the design, " +
  "then tap Looks right to start the next goal. Reply here with what is wrong to have it fixed.";

test("goal 1 built sends one message to look at it, with its pull requests and a Looks right button", async () => {
  const f = open();
  const { one } = await built(f);
  const looks = f.slack.unposted().filter((pending) => pending.kind === "look");
  expect(looks).toMatchObject([{ kind: "look", ref: `${one}:0`, goalId: one }]);
  const sent = lookMessage(looks[0]!, "https://factory.example");
  const text = JSON.stringify(sent.blocks);
  expect(text).toContain(JSON.stringify(lookWords));
  expect(sent.blocks).toContainEqual({
    type: "section",
    text: { type: "mrkdwn", text: "Pull requests: <https://github.com/acme/streaks/pull/11|#11>", verbatim: true },
  });
  expect(text).toContain('"action_id":"looks_right"');
  expect(text).toContain(`"value":"${one}:0"`);
  expect(text).not.toContain("/design/");
  expect(text).toContain(`/goals/${one}`);
  f.slack.posted({ kind: "look", ref: looks[0]!.ref, channel: "D1", ts: "5.1" });
  expect(f.slack.unposted().filter((pending) => pending.kind === "look")).toEqual([]);
});

test("the look message links staging's website, the phone app as a web page and the design beside it", async () => {
  const f = open();
  const { one } = await built(f);
  const apps = new AppReleaseStore(f.path);
  const repositoryId = f.goals.get(one)!.repositoryId;
  apps.setStagingLinks(repositoryId, { web: "https://web.example", phone: "https://phone.example" });
  apps.close();
  const [look] = f.slack.unposted().filter((pending) => pending.kind === "look");

  expect(lookMessage(look!).blocks).toContainEqual({
    type: "section",
    text: {
      type: "mrkdwn",
      text:
        "Look at it on staging: <https://web.example|Website> · <https://phone.example|Phone app> · " +
        "<https://phone.example/design/|Design>. Open the phone app on your phone.",
      verbatim: true,
    },
  });
});

test("staging links that are not plain https are left out of the look message", () => {
  const look = {
    ...shownBase,
    kind: "look" as const,
    ref: "g1:0",
    goalId: "g1",
    title: "The app with sample data",
    question: JSON.stringify({
      product: "Streaks",
      links: [],
      web: "https://w.example|<!channel>",
      phone: "javascript:x",
    }),
  };
  expect(JSON.stringify(lookMessage(look).blocks)).not.toContain("Look at it on staging");
});

test("only plain https pull request addresses become links in the look message", () => {
  const links = [
    "https://github.com/acme/streaks/pull/3",
    "https://github.com/acme/streaks/pull/4|<!channel>",
    "http://github.com/acme/streaks/pull/5",
    "javascript:alert(1)",
    "https://bitbucket.example/acme/streaks/pull-requests/6>",
    "https://bitbucket.example/acme/streaks/pull-requests/7",
  ];
  const look = {
    ...shownBase,
    kind: "look" as const,
    ref: "g1:0",
    goalId: "g1",
    title: "The app with sample data",
    question: JSON.stringify({ product: "Streaks", links }),
  };
  const mrkdwn = lookMessage(look).blocks.flatMap((block) =>
    block.type === "section" && block.text.type === "mrkdwn" ? [block.text.text] : [],
  );
  expect(mrkdwn).toEqual([
    "Pull requests: <https://github.com/acme/streaks/pull/3|#3> " +
      "<https://bitbucket.example/acme/streaks/pull-requests/7|#7>",
  ]);
});

test("Slack markup in goal 1's title stays plain text in the look message", async () => {
  const f = open();
  const { one } = await built(f);
  f.db.prepare("UPDATE goals SET title = ? WHERE id = ?").run("<!channel> *Sample*", one);
  const [look] = f.slack.unposted().filter((pending) => pending.kind === "look");
  const sent = lookMessage(look!, "https://factory.example");
  expect(sent.text).not.toContain("channel");
  for (const block of sent.blocks) {
    if (block.type === "section" && block.text.type === "mrkdwn") {
      expect(block.text.text).not.toContain("<!channel>");
    }
  }
});

test("Looks right starts the next goal, once", async () => {
  const f = open();
  const { one, two } = await built(f);
  const [look] = f.slack.unposted().filter((pending) => pending.kind === "look");
  f.slack.posted({ kind: "look", ref: look!.ref, channel: "D1", ts: "5.1" });
  expect(f.goals.startReadyPhases()).toEqual([]);

  await f.click(look!.ref, "U0SOMEONE", "looks_right");
  expect(f.goals.get(one)?.lookedAt).toBeUndefined();
  expect(f.said).toHaveLength(1);

  await f.click(look!.ref, owner, "looks_right");
  expect(f.said.at(-1)).toEqual({ channel: "D1", thread: "1.1", text: "Thanks. The next goal starts now." });
  expect(f.goals.get(one)?.lookedAt).toBe(f.clock.now);
  expect(f.goals.startReadyPhases()).toEqual([two]);

  await f.click(look!.ref, owner, "looks_right");
  expect(f.said.at(-1)?.text).toBe("This was already dealt with, so nothing was changed.");
  const [settled] = f.slack.settled();
  expect(settled).toMatchObject({ kind: "look", ts: "5.1", outcome: "You said it looks right." });
  const shown = f.slack.shown("look", settled!.ref);
  const text = JSON.stringify(settledMessage(settled!.outcome, shown, "https://factory.example").blocks);
  expect(text).toContain("You said it looks right.");
  expect(text).not.toContain("looks_right");
});

test("a reply instead sets a fix goal, and the owner is asked again once it is done", async () => {
  const f = open();
  const { one, two, finish } = await built(f);
  const [first] = f.slack.unposted().filter((pending) => pending.kind === "look");
  f.slack.posted({ kind: "look", ref: first!.ref, channel: "D1", ts: "5.1" });

  await f.message("The buttons are too small.", { thread_ts: "5.1" });
  expect(f.said.at(-1)).toEqual({
    channel: "D1",
    thread: "5.1",
    text: "I've set a goal to fix that. I'll ask again when it's done.",
  });
  const fix = f.goals.list().find((goal) => goal.fixesGoalId === one)!;
  expect(fix.description).toContain("The buttons are too small.");
  expect(f.goals.startReadyPhases()).toEqual([]);
  // Nothing new while the fix is being made.
  expect(f.slack.unposted().filter((pending) => pending.kind === "look")).toEqual([]);
  expect(f.slack.settled()).toEqual([]);

  finish(fix.id);
  const [second] = f.slack.unposted().filter((pending) => pending.kind === "look");
  expect(second).toMatchObject({ ref: `${one}:1`, goalId: one });
  const text = JSON.stringify(lookMessage(second!).blocks);
  expect(text).toContain("<https://github.com/acme/streaks/pull/12|#12>");
  expect(f.goals.startReadyPhases()).toEqual([]);
  f.slack.posted({ kind: "look", ref: second!.ref, channel: "D1", ts: "6.1" });

  // The first message's button still works, once.
  await f.click(first!.ref, owner, "looks_right");
  expect(f.said.at(-1)?.text).toBe("Thanks. The next goal starts now.");
  await f.click(second!.ref, owner, "looks_right");
  expect(f.said.at(-1)?.text).toBe("This was already dealt with, so nothing was changed.");
  expect(f.goals.startReadyPhases()).toEqual([two]);
  expect(
    f.slack
      .settled()
      .map((message) => message.ts)
      .sort(),
  ).toEqual(["5.1", "6.1"]);

  // Once it looks right, a reply no longer sets a fix.
  await f.message("Also the colours.", { thread_ts: "6.1" });
  expect(f.said.at(-1)?.text).toBe("This was already dealt with, so nothing was changed.");
  expect(f.goals.list().filter((goal) => goal.fixesGoalId === one)).toHaveLength(1);
});

test("someone else's reply to the look message sets no fix", async () => {
  const f = open();
  const { one } = await built(f);
  const [look] = f.slack.unposted().filter((pending) => pending.kind === "look");
  f.slack.posted({ kind: "look", ref: look!.ref, channel: "D1", ts: "5.1" });
  await f.message("Make it red.", { thread_ts: "5.1", user: "U0SOMEONE" });
  expect(f.said).toHaveLength(1);
  expect(f.goals.list().filter((goal) => goal.fixesGoalId === one)).toEqual([]);
});

test("status <app> shows the app's checklist, matched by repository name in any case; plain status is unchanged", async () => {
  const f = open();
  const asked: string[] = [];
  const app = { id: "r9", owner: "acme", name: "Bakery-App", defaultBranch: "main" };
  f.deps.checklist = {
    apps: () => [app],
    run: async (repository) => {
      asked.push(repository.name);
      return [
        { item: "Shared secrets are set", state: "done" },
        {
          item: "Expo project ID is filled in",
          state: "owner",
          detail: "Put the Expo project ID in apps/mobile/app.config.ts.",
        },
        { item: "Staging is set up", state: "failed", detail: "GitHub could not be reached." },
      ];
    },
  };
  await f.message("status bakery-app");
  expect(asked).toEqual(["Bakery-App"]);
  const text = f.said.at(-1)?.text ?? "";
  expect(text).toContain("Done: Shared secrets are set");
  expect(text).toContain(
    "Needs you: Expo project ID is filled in (Put the Expo project ID in apps/mobile/app.config.ts.)",
  );
  expect(text).toContain("Failed: Staging is set up (GitHub could not be reached.)");

  await f.message("status");
  expect(f.said.at(-1)?.text).toContain("waiting for you");
  expect(asked).toHaveLength(1);
});

test("status <app> keeps a long checklist detail, so the Settings link in it is not cut", async () => {
  const f = open();
  const detail =
    "Add APP_STORE_CONNECT_KEY, APP_STORE_CONNECT_KEY_ID, APP_STORE_CONNECT_ISSUER in Settings → Shared by every app (/settings). It is needed for the first phone build.";
  f.deps.checklist = {
    apps: () => [{ id: "r9", owner: "acme", name: "bakery", defaultBranch: "main" }],
    run: async () => [{ item: "App Store Connect key is set", state: "owner", detail }],
  };
  await f.message("status bakery");
  expect(f.said.at(-1)?.text).toContain("Settings → Shared by every app (/settings)");
});

test("status <app> for an unknown app lists the app repositories", async () => {
  const f = open();
  f.deps.checklist = {
    apps: () => [
      { id: "r1", owner: "acme", name: "bakery", defaultBranch: "main" },
      { id: "r2", owner: "acme", name: "garage", defaultBranch: "main" },
    ],
    run: async () => {
      throw new Error("must not be asked");
    },
  };
  await f.message("status florist");
  const text = f.said.at(-1)?.text ?? "";
  expect(text).toContain("florist");
  expect(text).toContain("• bakery");
  expect(text).toContain("• garage");
});
