import { afterEach, expect, test } from "vitest";
import { defaultPolicy, deliverDue, type SlackConfig } from "../src/notifications/slack.ts";
import { createLeadRound } from "../src/server/lead-round.ts";
import { recordLimits } from "../src/storage/limits.ts";
import { NotificationStore } from "../src/storage/notifications.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) {
    clean();
  }
  cleanLead();
});

const slack: SlackConfig = {
  enabled: true,
  token: "xoxb-test-value",
  to: "U1OWNER",
  origin: "https://factory.example.com",
};

function setup(options: { on?: boolean } = {}) {
  const f = openLead(options);
  f.clock.now = Date.now();
  const outbox = new NotificationStore(f.path);
  const round = createLeadRound(f.path, { client: () => null, now: () => f.clock.now });
  cleanups.push(() => {
    outbox.close();
    round.close();
  });
  /** What is sent now: the line a phone shows, and everything in the message. */
  const sent = async () => {
    const bodies: { text: string; all: string }[] = [];
    await deliverDue(outbox, slack, {
      now: () => f.clock.now,
      policy: { ...defaultPolicy, maxAgeMs: 7 * 24 * 60 * 60_000 },
      limit: 100,
      fetcher: async (_url, init) => {
        const all = String(init.body);
        bodies.push({ text: (JSON.parse(all) as { text: string }).text, all });
        return Response.json({ ok: true, channel: "D1", ts: "1.1" });
      },
    });

    return bodies;
  };
  /** The worker's and the factory's changes of a job, which set off the usual alerts. */
  const changes = (id: string, ...states: string[]) => {
    for (const to of states) {
      f.db
        .prepare(`
        INSERT INTO job_events (job_id, sequence, type, data, created_at)
        SELECT ?, MAX(sequence) + 1, 'state_changed', json_object('from', 'working', 'to', ?), ? FROM job_events
        WHERE job_id = ?
      `)
        .run(id, to, new Date(f.clock.now).toISOString(), id);
    }
  };

  return { ...f, round, sent, changes };
}

test("one alert for each question, with fixed words and a link, and never its text", async () => {
  const f = setup();
  const { id, number } = f.job();
  f.lead.ask({
    subject: { jobId: id },
    kind: "failure",
    question: "zzqq-question",
    recommendation: "zzqq-advice",
    reason: "zzqq-reason",
  });
  const goal = f.planned();
  f.lead.ask({ subject: { goalId: goal.id }, kind: "plan", question: "zzqq-plan", reason: "zzqq-reason" });
  // Asking the same again is the same question.
  f.lead.ask({ subject: { goalId: goal.id }, kind: "plan", question: "zzqq-plan", reason: "zzqq-reason" });
  const alerts = await f.sent();

  expect(alerts.map(({ text }) => text)).toEqual([
    `Factory needs you on job #${number}.`,
    "Factory needs you on a plan.",
  ]);
  expect(alerts[0].all).toContain(`https://factory.example.com/work#job-${id}`);
  expect(alerts[1].all).toContain(`https://factory.example.com/goals/${goal.id}`);
  expect(JSON.stringify(alerts)).not.toContain("zzqq");
  expect(JSON.stringify(alerts)).not.toContain("Add a basket");
  expect(await f.sent()).toEqual([]);
});

test("the other job alerts stop where the lead is on, and go on elsewhere", async () => {
  const quiet = setup();
  quiet.changes(quiet.job().id, "waiting", "ready", "done", "failed");
  expect(await quiet.sent()).toEqual([]);

  const usual = setup({ on: false });
  usual.changes(usual.job().id, "waiting", "ready", "done", "failed");
  expect(await usual.sent()).toHaveLength(4);
});

test("while the lead is paused the usual alerts come back, but never for its own runs", async () => {
  const f = setup();
  const { id } = f.job();
  f.delivered(id);
  const run = f.lead.queueRun({
    subject: { jobId: id },
    kind: "review",
    version: f.jobs.get(id)!.version,
    material: { title: "x", small: false, sections: [] },
  })!;
  f.lead.setSettings({ paused: true });
  f.changes(id, "ready");
  f.changes(f.lead.run(run)!.jobId, "done", "failed");
  expect((await f.sent()).map(({ text }) => text)).toEqual([expect.stringContaining("is ready for review")]);
});

test("a finished goal is told once", async () => {
  const f = setup();
  const goal = f.planned();
  const [id] = f.goals.approve(goal.id, f.goals.latestPlan(goal.id)!.plan);
  await f.round.run();
  expect(await f.sent()).toEqual([]);
  f.db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(id);
  f.changes(id, "done");
  await f.round.run();
  await f.round.run();
  const alerts = await f.sent();
  expect(alerts.map(({ text }) => text)).toEqual(["A goal is finished."]);
  expect(alerts[0].all).toContain(`/goals/${goal.id}`);
});

test("a goal that finished long before is not news", async () => {
  const f = setup();
  const goal = f.planned();
  const [id] = f.goals.approve(goal.id, f.goals.latestPlan(goal.id)!.plan);
  f.db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(id);
  f.changes(id, "done");
  f.clock.now += 24 * 60 * 60_000;
  await f.round.run();
  expect(await f.sent()).toEqual([]);
});

test("running out of runs for the day is told once a day, and only when something waits", async () => {
  const f = setup();
  f.lead.setSettings({ runsPerDay: 1 });
  f.attempt(f.job("One").id, "failed");
  await f.round.run();
  expect(await f.sent()).toEqual([]);
  f.attempt(f.job("Two").id, "failed");
  await f.round.run();
  await f.round.run();
  expect((await f.sent()).map(({ text }) => text)).toEqual(["The lead agent is paused."]);
});

test("the lead's usage limit is told once, however often it is found again", async () => {
  const f = setup();
  f.attempt(f.job().id, "failed");
  await f.round.run();
  const reach = (minutes: number) =>
    recordLimits(f.db, "claude", { windows: [], reached: true, resetsAt: f.clock.now + minutes * 60_000 }, f.clock.now);
  reach(30);
  await f.round.run();
  f.clock.now += 31 * 60_000;
  reach(30);
  await f.round.run();
  expect((await f.sent()).map(({ text }) => text)).toEqual(["The lead agent waits for its usage limit."]);
});
