import { afterEach, expect, test } from "vitest";
import { createSlackChat } from "../src/server/slack-chat.ts";
import { handleSlack } from "../src/slack/handle.ts";
import { noticeMessage } from "../src/slack/messages.ts";
import { SlackStore } from "../src/storage/slack.ts";
import { TokenStore } from "../src/storage/tokens.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const closing: (() => void)[] = [];
afterEach(() => {
  for (const close of closing.splice(0)) {
    close();
  }
  cleanLead();
});

function open() {
  const f = openLead();
  const slack = new SlackStore(f.path, { now: () => f.clock.now });
  closing.push(() => slack.close());
  slack.setOwner("U0OWNER");

  return { ...f, slack };
}

test("a finished goal is told once, with its name", () => {
  const f = open();
  const goal = f.goal("A basket");
  f.lead.alert("goal_finished", goal.id, goal.id);
  const notices = f.slack.notices();
  expect(notices).toMatchObject([{ status: "goal_finished", goalId: goal.id, title: "A basket" }]);
  f.slack.told(notices[0].ref, { channel: "D1", ts: "1.1" });
  expect(f.slack.notices()).toEqual([]);
  expect(f.slack.settled()).toEqual([]);
});

test.each(["lead_paused", "lead_limit"] as const)("%s is told", (status) => {
  const f = open();
  f.lead.alert(status, "k");
  expect(f.slack.notices()).toMatchObject([{ status, goalId: null }]);
});

test("what already has a message of its own, and old news, are not notices", () => {
  const f = open();
  const job = f.job();
  f.delivered(job.id);
  f.lead.ask({ subject: { jobId: job.id }, kind: "review", question: "May I?", reason: "r" });
  f.lead.alert("lead_paused", "old", undefined, new Date(f.clock.now - 3 * 60 * 60_000).toISOString());
  expect(f.slack.notices()).toEqual([]);
});

test("a goal's title stays plain text", () => {
  const sent = noticeMessage(
    { ref: "r", status: "goal_finished", goalId: "g1", title: "<!channel> basket" },
    "https://factory.example",
  );
  expect(sent.text).toBe("A goal is finished.");
  for (const block of sent.blocks) {
    if (block.type === "section" && block.text.type === "mrkdwn") {
      expect(block.text.text).toBe("<https://factory.example/goals/g1|Open in Factory>");
    }
  }
});

test("a reply under a notice changes nothing and says so", async () => {
  const f = open();
  f.lead.alert("lead_limit", "k");
  f.slack.told(f.slack.notices()[0].ref, { channel: "D1", ts: "1.1" });
  const said: string[] = [];
  await handleSlack(
    {
      slack: f.slack,
      lead: f.lead,
      jobs: f.jobs,
      goals: f.goals,
      repositories: f.repositories,
      settings: f.settings,
      approveProduct: async () => {
        throw new Error("Nothing is approved under a notice");
      },
      log: () => {},
      say: async (_channel, text) => void said.push(text),
    },
    {
      type: "events_api",
      payload: {
        event_id: "Ev1",
        event: {
          type: "message",
          channel_type: "im",
          channel: "D1",
          user: "U0OWNER",
          text: "ok",
          ts: "2",
          thread_ts: "1.1",
        },
      },
    },
  );
  expect(said).toEqual([expect.stringContaining("nothing to answer")]);
});

test("the chat sends a notice once", async () => {
  const f = open();
  const secretKey = Buffer.alloc(32, 7);
  const tokens = new TokenStore(f.path, { secretKey });
  tokens.set("slack_bot", "xoxb-test-value");
  tokens.set("slack_app", "xapp-test-value");
  // The chat reads the real clock.
  f.lead.alert("lead_paused", "today", undefined, new Date().toISOString());
  const posted: string[] = [];
  const chat = createSlackChat(f.path, {
    secretKey,
    open: () => ({ send: () => {}, close: () => {}, addEventListener: () => {} }),
    fetcher: async (url, init) => {
      if (url.endsWith("chat.postMessage")) {
        posted.push(String(init.body));
      }

      return Response.json({ ok: true, url: "wss://example.test/link", channel: "D1", ts: "1.1" });
    },
  });
  closing.push(() => {
    chat.close();
    tokens.close();
  });
  await chat.run();
  await chat.run();
  expect(posted).toEqual([expect.stringContaining("used up its runs for today")]);
});
