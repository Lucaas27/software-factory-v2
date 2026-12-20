import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  deliverDue,
  type Fetch,
  plainSummary,
  readSlackConfig,
  readTrustedOrigin,
  type SlackConfig,
  slackMessage,
} from "../src/notifications/slack.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { NotificationStore, type OutboxPolicy } from "../src/storage/notifications.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const bot = "xoxb-test-value";
const owner = "U1OWNER";
const origin = "https://factory.example.com";
const on: SlackConfig = { enabled: true, token: bot, to: owner, origin };
const policy: OutboxPolicy = { maxAttempts: 3, maxAgeMs: 60 * 60_000, backoffMs: () => 1_000 };
const secretTitle = "Rotate the Acme payroll keys";
const secretQuestion = "Which Acme production password should I use?";
const dirs: string[] = [];

type Body = { text: string; blocks?: { text?: { text: string }; elements?: { text: string }[] }[] };

/** Every visible line of a payload, the fallback text and each block, as one string. */
function flat(body: Body): string {
  return [body.text, ...(body.blocks ?? []).flatMap((b) => [b.text?.text, ...(b.elements ?? []).map((e) => e.text)])]
    .filter(Boolean)
    .join("\n");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function open() {
  const dir = mkdtempSync(join(tmpdir(), "factory-notify-"));
  dirs.push(dir);
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const outbox = new NotificationStore(path);
  const repository = repositories.create({ provider: "github", owner: "acme", name: "payroll", defaultBranch: "main" });
  settings.update({ version: settings.get().version, maxConcurrent: 2, enabledProviders: ["claude"] });
  const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: ["claude"] }).token);

  /** A job a worker has claimed and started. */
  const start = (slackSummary?: string) => {
    const job = jobs.create({
      repositoryId: repository.id,
      title: secretTitle,
      description: secretQuestion,
      provider: "claude",
      workerId: null,
      changeType: "feat",
      ...(slackSummary === undefined ? {} : { slackSummary }),
    }).job;
    const lease = claims.claimForCredential(credential, randomUUID())!;
    const reference = { attemptId: lease.attemptId, generation: lease.generation };
    claims.reportForCredential(credential, reference, "working");

    return {
      job,
      report: (state: "working" | "waiting" | "verifying" | "failed") =>
        claims.reportForCredential(credential, reference, state),
      ready: () =>
        claims.reportForCredential(credential, reference, "ready", {
          status: "pull_request_open",
          branch: "feat/x",
          headSha: "c".repeat(40),
          pullRequestUrl: "https://github.com/acme/payroll/pull/9",
          pullRequestNumber: 9,
          detail: "Waiting.",
        }),
    };
  };

  /** The planner job at the front of the queue writes its plan. */
  const plan = () => {
    const lease = claims.claimForCredential(credential, randomUUID())!;
    const reference = { attemptId: lease.attemptId, generation: lease.generation };
    claims.reportForCredential(credential, reference, "working");
    claims.reportForCredential(credential, reference, "verifying");
    claims.reportForCredential(credential, reference, "ready", undefined, {}, undefined, undefined, {
      summary: "One job.",
      jobs: [{ title: "Do it", description: "", changeType: "feat", acceptanceCriteria: [], dependsOn: [] }],
    });
  };

  return {
    path,
    repositoryId: repository.id,
    jobs,
    outbox,
    start,
    plan,
    close() {
      for (const store of [repositories, settings, jobs, claims, workers, outbox]) {
        store.close();
      }
    },
  };
}

/** Slack's own answers, for the statuses the tests use: 200 is a sent message, 429 a rate limit, 5xx Slack's trouble. */
function slackAnswer(status: number): Response {
  if (status === 200) {
    return Response.json({ ok: true, channel: "D1", ts: "1.1" });
  }

  if (status === 429) {
    return Response.json({ ok: false, error: "ratelimited" }, { status, headers: { "retry-after": "120" } });
  }

  if (status === 408 || status >= 500) {
    return Response.json({ ok: false, error: "internal_error" }, { status });
  }

  // Slack answers 200 with an error code for a token it refuses or a person it cannot find.
  return Response.json({ ok: false, error: "invalid_auth" });
}

function sink(...statuses: number[]) {
  const calls: { url: string; init: RequestInit; text: string }[] = [];
  const fetcher: Fetch = vi.fn(async (url, init) => {
    const status = statuses.length > 1 ? statuses.shift()! : (statuses[0] ?? 200);
    calls.push({ url, init, text: flat(JSON.parse(String(init.body))) });

    return slackAnswer(status);
  });

  return { calls, fetcher };
}

const rows = (path: string) => {
  const db = openDatabase(path);

  try {
    return db.prepare("SELECT * FROM notification_outbox ORDER BY rowid").all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
};

/** Takes a job through every change worth hearing about, and returns the job. */
function everyStatus(f: ReturnType<typeof open>) {
  const run = f.start();
  run.report("waiting");
  run.report("working");
  run.report("verifying");
  run.ready();
  f.jobs.transition(run.job.id, f.jobs.get(run.job.id)!.version, "done");
  const failing = f.start();
  failing.report("failed");

  return { done: run.job, failed: failing.job };
}

test("each change into waiting, ready, done and failed is listed once, and no other change is", () => {
  const f = open();
  const { done, failed } = everyStatus(f);
  const list = rows(f.path);
  f.close();

  expect(list.map((row) => [row.job_id, row.status])).toEqual([
    [done.id, "waiting"],
    [done.id, "ready"],
    [done.id, "done"],
    [failed.id, "failed"],
  ]);
  expect(new Set(list.map((row) => row.event_id)).size).toBe(4);
  expect(list.every((row) => row.state === "pending")).toBe(true);
});

test("the same job waiting twice is two genuine changes with two ids", () => {
  const f = open();
  const run = f.start();
  run.report("waiting");
  run.report("working");
  run.report("waiting");
  const list = rows(f.path);
  f.close();

  expect(list).toHaveLength(2);
  expect(list[0]!.event_id).not.toBe(list[1]!.event_id);
});

test("the trigger cannot list one change twice", () => {
  const f = open();
  const { job } = f.start();
  f.close();
  const db = openDatabase(join(dirs[0]!, "factory.sqlite"));
  const insert = db.prepare(
    "INSERT INTO job_events (job_id, sequence, type, data, created_at) VALUES (?, 99, 'state_changed', ?, ?)",
  );
  insert.run(job.id, JSON.stringify({ from: "working", to: "waiting" }), new Date().toISOString());
  expect(() => insert.run(job.id, "{}", "x")).toThrow();
  const count = db.prepare("SELECT count(*) AS n FROM notification_outbox WHERE event_id = ?").get(`${job.id}.99`);
  db.close();

  expect(count).toMatchObject({ n: 1 });
});

const target = { token: bot, to: owner };

test("disabled by default: nothing is sent, and nothing is switched on without the Slack chat", () => {
  expect(readSlackConfig({}, target)).toEqual({ enabled: false });
  expect(readSlackConfig({ FACTORY_NOTIFY_SLACK_ENABLED: "yes" }, target)).toEqual({ enabled: false });
  expect(readSlackConfig({ FACTORY_NOTIFY_SLACK_ENABLED: "true" }, null)).toMatchObject({
    enabled: false,
    problem: expect.any(String),
  });
  expect(readSlackConfig({ FACTORY_NOTIFY_SLACK_ENABLED: "true" }, target)).toEqual({
    enabled: true,
    token: bot,
    to: owner,
    originProblem: expect.any(String),
  });
});

test("an old webhook address in the environment is ignored, and nothing is sent to it", async () => {
  const config = readSlackConfig(
    {
      FACTORY_NOTIFY_SLACK_ENABLED: "true",
      FACTORY_NOTIFY_SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/old",
    },
    target,
  );
  const f = open();
  f.start().report("waiting");
  const { calls, fetcher } = sink(200);

  await deliverDue(f.outbox, config, { fetcher, policy });
  f.close();

  expect(calls.map((call) => call.url)).toEqual(["https://slack.com/api/chat.postMessage"]);
});

test("an alert goes to the owner as the Slack app, with the bot token", async () => {
  const f = open();
  f.start().report("waiting");
  const { calls, fetcher } = sink(200);

  await deliverDue(f.outbox, on, { fetcher, policy });
  f.close();

  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://slack.com/api/chat.postMessage");
  expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${bot}`);
  expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
    channel: owner,
    unfurl_links: false,
    unfurl_media: false,
  });
});

test("a message Slack will never take, or a token it refuses, is given up on", async () => {
  const f = open();
  f.start().report("waiting");
  const invalid: Fetch = async () => Response.json({ ok: false, error: "invalid_blocks" });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});

  expect(await deliverDue(f.outbox, on, { fetcher: invalid, policy })).toEqual({ sent: 0, retrying: 0, abandoned: 1 });
  f.close();
  errors.mockRestore();
});

test("disabled mode sends nothing and leaves the list alone", async () => {
  const f = open();
  everyStatus(f);
  const { calls, fetcher } = sink(200);
  const round = await deliverDue(f.outbox, { enabled: false }, { fetcher, policy });
  const counts = f.outbox.counts();
  f.close();

  expect(round).toEqual({ sent: 0, retrying: 0, abandoned: 0 });
  expect(calls).toHaveLength(0);
  expect(counts).toEqual({ pending: 4 });
});

test("all four statuses are sent once each, then never again", async () => {
  const f = open();
  everyStatus(f);
  const { calls, fetcher } = sink(200);

  expect(await deliverDue(f.outbox, on, { fetcher, policy })).toEqual({ sent: 4, retrying: 0, abandoned: 0 });
  expect(await deliverDue(f.outbox, on, { fetcher, policy, now: () => Date.now() + 10 * 60_000 })).toEqual({
    sent: 0,
    retrying: 0,
    abandoned: 0,
  });
  f.close();

  expect(calls.map((call) => /status: (\w+)/.exec(call.text)![1])).toEqual([
    "waiting_for_answer",
    "ready_for_review",
    "done",
    "failed",
  ]);
  expect(new Set(calls.map((call) => /event: (\S+)/.exec(call.text)![1])).size).toBe(4);
  expect(
    calls.every((call) => call.url === "https://slack.com/api/chat.postMessage" && call.init.method === "POST"),
  ).toBe(true);
  expect(calls.every((call) => call.init.redirect === "error")).toBe(true);
});

test("a message holds ids, a status and a time, and nothing a person or agent wrote", async () => {
  const f = open();
  const { done } = everyStatus(f);
  const { calls, fetcher } = sink(200);
  await deliverDue(f.outbox, on, { fetcher, policy });
  f.close();

  const text = calls.map((call) => call.text).join("\n");

  expect(text).toContain(done.id);
  expect(text).toMatch(/time: \d{4}-\d\d-\d\dT/);

  for (const hidden of [
    secretTitle,
    secretQuestion,
    "acme",
    "payroll",
    "feat/x",
    "pull/9",
    "xoxb",
    "not-a-real-bot-token",
    "Summary:",
  ]) {
    expect(text, hidden).not.toContain(hidden);
  }

  expect(Object.keys(JSON.parse(String(vi.mocked(fetcher).mock.calls[0]![1].body))).sort()).toEqual([
    "blocks",
    "channel",
    "text",
    "unfurl_links",
    "unfurl_media",
  ]);
});

test("the message for an unnumbered job leaves the number out", () => {
  const text = flat(
    slackMessage({
      eventId: "j.2",
      jobId: "j",
      jobNumber: null,
      status: "done",
      planReady: false,
      occurredAt: "2026-01-01T00:00:00.000Z",
      slackSummary: null,
      attempt: 1,
    }),
  );

  expect(text).not.toContain("number:");
  expect(text).toContain("status: done");
});

test("a failed send is retried after its wait, with the same event id, and then stops", async () => {
  const f = open();
  const run = f.start();
  run.report("waiting");
  const { calls, fetcher } = sink(503, 500, 200);
  let now = Date.now();
  const options = { fetcher, policy, now: () => now };

  expect(await deliverDue(f.outbox, on, options)).toEqual({ sent: 0, retrying: 1, abandoned: 0 });
  // Too soon.
  expect(await deliverDue(f.outbox, on, options)).toEqual({ sent: 0, retrying: 0, abandoned: 0 });
  now += 1_000;
  expect(await deliverDue(f.outbox, on, options)).toEqual({ sent: 0, retrying: 1, abandoned: 0 });
  now += 1_000;
  expect(await deliverDue(f.outbox, on, options)).toEqual({ sent: 1, retrying: 0, abandoned: 0 });
  now += 60_000;
  expect(await deliverDue(f.outbox, on, options)).toEqual({ sent: 0, retrying: 0, abandoned: 0 });
  f.close();

  expect(calls).toHaveLength(3);
  expect(new Set(calls.map((call) => call.text)).size).toBe(1);
});

test("tries are bounded, and a refusal is given up on at once", async () => {
  const f = open();
  const first = f.start();
  first.report("waiting");
  const down = sink(500);
  let now = Date.now();
  const results = [];

  for (let index = 0; index < 5; index += 1) {
    results.push(await deliverDue(f.outbox, on, { fetcher: down.fetcher, policy, now: () => now }));
    now += 1_000;
  }

  expect(down.calls).toHaveLength(3);
  expect(results.map((round) => round.abandoned)).toEqual([0, 0, 1, 0, 0]);
  expect(f.outbox.counts()).toEqual({ abandoned: 1 });

  const second = f.start();
  second.report("failed");
  const refused = sink(404);
  expect(await deliverDue(f.outbox, on, { fetcher: refused.fetcher, policy, now: () => now })).toEqual({
    sent: 0,
    retrying: 0,
    abandoned: 1,
  });
  expect(refused.calls).toHaveLength(1);
  f.close();
});

test("a network error is retried, and 429 waits as long as it asks", async () => {
  const f = open();
  f.start().report("waiting");
  const calls: number[] = [];
  const fetcher: Fetch = async () => {
    calls.push(calls.length);

    if (calls.length === 1) {
      throw new TypeError(`connect failed with ${bot}`);
    }

    return slackAnswer(429);
  };
  let now = Date.now();
  const options = { fetcher, policy: { ...policy, maxAttempts: 5 }, now: () => now };
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});

  expect(await deliverDue(f.outbox, on, options)).toMatchObject({ retrying: 1 });
  now += 1_000;
  expect(await deliverDue(f.outbox, on, options)).toMatchObject({ retrying: 1 });
  now += 60_000;
  expect(await deliverDue(f.outbox, on, options)).toMatchObject({ retrying: 0 });
  now += 61_000;
  expect(await deliverDue(f.outbox, on, options)).toMatchObject({ retrying: 1 });
  f.close();
  errors.mockRestore();

  expect(calls).toHaveLength(3);
});

test("after a restart, the unsent changes are still there and are sent once", async () => {
  const f = open();
  const run = f.start();
  run.report("waiting");
  const down = sink(500);
  const now = Date.now();
  await deliverDue(f.outbox, on, { fetcher: down.fetcher, policy, now: () => now });
  const path = f.path;
  f.close();

  const restarted = new NotificationStore(path);
  const up = sink(200);
  expect(await deliverDue(restarted, on, { fetcher: up.fetcher, policy, now: () => now + 1_000 })).toMatchObject({
    sent: 1,
  });
  expect(down.calls[0]!.text).toBe(up.calls[0]!.text);
  expect(await deliverDue(restarted, on, { fetcher: up.fetcher, policy, now: () => now + 60_000 })).toMatchObject({
    sent: 0,
  });
  restarted.close();
  expect(up.calls).toHaveLength(1);
});

test("a try that was cut short by a crash still counts, so tries stay bounded", () => {
  const f = open();
  f.start().report("waiting");
  const now = Date.now();

  for (let index = 0; index < 3; index += 1) {
    expect(f.outbox.claimDue(now + index * 1_000, policy)).toHaveLength(1);
  }

  expect(f.outbox.claimDue(now + 10_000, policy)).toHaveLength(0);
  expect(f.outbox.counts()).toEqual({ abandoned: 1 });
  f.close();
});

test("changes from before notifications were switched on are skipped, not announced", async () => {
  const f = open();
  f.start().report("waiting");
  const { calls, fetcher } = sink(200);

  expect(await deliverDue(f.outbox, on, { fetcher, policy, now: () => Date.now() + 3 * 60 * 60_000 })).toEqual({
    sent: 0,
    retrying: 0,
    abandoned: 0,
  });
  expect(f.outbox.counts()).toEqual({ expired: 1 });
  expect(calls).toHaveLength(0);
  f.close();
});

test("a send never blocks the jobs: a hanging sink does not stop a change being saved", async () => {
  const f = open();
  f.start().report("waiting");
  const hanging: Fetch = () => new Promise(() => {});
  void deliverDue(f.outbox, on, { fetcher: hanging, policy });
  const second = f.start();
  second.report("failed");

  expect(f.jobs.get(second.job.id)!.state).toBe("failed");
  expect(rows(f.path)).toHaveLength(2);
  f.close();
});

test("a local fake sink receives the real request and answers ok", async () => {
  const received: { method?: string; path?: string; type?: string; body: string }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      received.push({ method: request.method, path: request.url, type: request.headers["content-type"], body });
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, channel: "D1", ts: "1.1" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const { port } = server.address() as AddressInfo;
    const f = open();
    f.start().report("waiting");
    // The fake sink stands in for Slack: the same request, sent to this machine instead of the real address.
    const local: Fetch = (url, init) => fetch(url.replace("https://slack.com/", `http://127.0.0.1:${port}/`), init);
    const round = await deliverDue(f.outbox, on, { fetcher: local, policy });
    f.close();

    expect(round.sent).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      method: "POST",
      path: "/api/chat.postMessage",
      type: "application/json; charset=utf-8",
    });
    expect(flat(JSON.parse(received[0]!.body))).toContain("status: waiting_for_answer");
  } finally {
    server.close();
  }
});

test("the token is never written to the log", async () => {
  const f = open();
  f.start().report("failed");
  const lines: string[] = [];
  const spies = [vi.spyOn(console, "error"), vi.spyOn(console, "log"), vi.spyOn(console, "warn")];

  for (const spy of spies) {
    spy.mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  }

  const fetcher: Fetch = async () => {
    throw new Error(`failed to fetch with ${bot}`);
  };
  let now = Date.now();

  for (let index = 0; index < 4; index += 1) {
    await deliverDue(f.outbox, on, { fetcher, policy, now: () => now });
    now += 1_000;
  }

  f.close();

  for (const spy of spies) {
    spy.mockRestore();
  }

  expect(lines.length).toBeGreaterThan(0);
  expect(lines.join("\n")).not.toContain("not-a-real-bot-token");
  expect(lines.join("\n")).not.toContain("xoxb");
});

const sample = (over: Partial<Parameters<typeof slackMessage>[0]> = {}) => ({
  eventId: "j1.2",
  jobId: "j1",
  jobNumber: 7,
  status: "ready" as const,
  planReady: false,
  occurredAt: "2026-01-01T00:00:00.000Z",
  slackSummary: null,
  attempt: 1,
  ...over,
});

test("every status carries the exact job link, and the summary only when one was typed", async () => {
  const f = open();
  const run = f.start("Dark mode for settings");
  run.report("waiting");
  run.report("working");
  run.report("verifying");
  run.ready();
  f.jobs.transition(run.job.id, f.jobs.get(run.job.id)!.version, "done");
  const failing = f.start("Fix the login page");
  failing.report("failed");
  const old = f.start();
  old.report("waiting");
  const { calls, fetcher } = sink(200);
  await deliverDue(f.outbox, on, { fetcher, policy, limit: 20 });
  f.close();

  expect(calls).toHaveLength(5);
  const link = (id: string) => `<${origin}/work#job-${id}|Open job>`;
  const forJob = (id: string) => calls.filter((call) => call.text.includes(`job: ${id}`));

  expect(forJob(run.job.id)).toHaveLength(3);
  for (const call of forJob(run.job.id)) {
    expect(call.text).toContain(link(run.job.id));
    expect(call.text).toContain("Summary: Dark mode for settings");
  }
  expect(forJob(failing.job.id)[0]!.text).toContain(link(failing.job.id));
  expect(forJob(failing.job.id)[0]!.text).toContain("Summary: Fix the login page");
  // A job with no summary still gets its alert and its link.
  expect(forJob(old.job.id)[0]!.text).toContain(link(old.job.id));
  expect(forJob(old.job.id)[0]!.text).not.toContain("Summary:");
  // Nothing but the typed line leaves: no title, brief, repository, branch or pull request.
  for (const call of calls) {
    for (const hidden of [secretTitle, secretQuestion, "acme", "payroll", "feat/x", "pull/9"]) {
      expect(call.text, hidden).not.toContain(hidden);
    }
  }
});

test("previews are switched off in the request body", async () => {
  const f = open();
  f.start("x").report("waiting");
  const { fetcher } = sink(200);
  await deliverDue(f.outbox, on, { fetcher, policy });
  f.close();

  expect(JSON.parse(String(vi.mocked(fetcher).mock.calls[0]![1].body))).toMatchObject({
    unfurl_links: false,
    unfurl_media: false,
  });
});

test("a summary only ever sits in a plain_text field, never in markup Slack reads", () => {
  const hostile = [
    "<!channel> <!here> <@U123> <#C123> <!subteam^S1> <https://evil.example|click> <mailto:a@b.c|x>",
    "&amp; *bold* _it_ ~x~ `c` :tada: https://evil.example www.evil.example evil.example a@evil.example",
  ].join(" ");
  const message = slackMessage(sample({ slackSummary: hostile }), origin);
  const markup = (message.blocks as { text?: { type: string; text: string } }[])
    .map((block) => block.text)
    .filter((text) => text && text.type !== "plain_text");

  // The typed text is kept as typed, in a plain_text field with emoji codes off.
  const typed = JSON.stringify(message.blocks).includes(JSON.stringify(plainSummary(hostile)).slice(1, -1));
  expect(typed).toBe(true);
  expect(message.blocks).toContainEqual({
    type: "section",
    text: { type: "plain_text", text: `Summary: ${plainSummary(hostile)}`, emoji: false },
  });
  // The only field Slack reads as markup is our own link. The fallback text carries no typed text at all.
  expect(markup).toEqual([{ type: "mrkdwn", text: `<${origin}/work#job-j1|Open job>`, verbatim: true }]);
  expect(message.text).toBe("Factory job #7 is ready for review.");
  expect(message.text).not.toMatch(/[<>.:@]\w|evil/);
  expect(JSON.stringify(message).match(/"type":"mrkdwn"/g)).toHaveLength(1);
  expect(plainSummary("a\nb\t c")).toBe("a b c");
  expect(plainSummary("x".repeat(200))).toHaveLength(120);
});

test("hostile summaries reach a local fake sink as plain_text only, with previews off", async () => {
  const f = open();
  const hostile = "<!channel> <@U123> <https://evil.example|go> example.com https://evil.example www.evil.example *x*";
  f.start(hostile).report("waiting");
  const received: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push(body);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, channel: "D1", ts: "1.1" }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const local = (url: string, init: RequestInit) =>
    fetch(url.replace("https://slack.com/", `http://127.0.0.1:${port}/`), init);

  try {
    await deliverDue(f.outbox, on, { fetcher: local, policy });
  } finally {
    server.close();
    f.close();
  }

  const body = JSON.parse(received[0]!);
  expect(body).toMatchObject({ unfurl_links: false, unfurl_media: false });
  expect(body.text).not.toContain("evil");
  expect(body.text).not.toContain("example");
  const summaryBlock = body.blocks.find((b: { text?: { text: string } }) => b.text?.text.startsWith("Summary:"));
  expect(summaryBlock.text).toEqual({ type: "plain_text", text: `Summary: ${hostile}`, emoji: false });
  expect(body.blocks.filter((b: { text?: { type: string } }) => b.text?.type === "mrkdwn")).toHaveLength(1);
});

test("a link only ever goes to the configured plain https origin", () => {
  expect(readTrustedOrigin("https://factory.example.com")).toEqual({ origin });
  expect(readTrustedOrigin("https://factory.example.com/")).toEqual({ origin });

  for (const bad of [
    undefined,
    "",
    "http://factory.example.com",
    "https://user:pw@factory.example.com",
    "https://factory.example.com/app",
    "https://factory.example.com?x=1",
    "javascript:alert(1)",
    "not a url",
  ]) {
    expect("problem" in readTrustedOrigin(bad), String(bad)).toBe(true);
  }

  const config = readSlackConfig(
    { FACTORY_NOTIFY_SLACK_ENABLED: "true", FACTORY_PUBLIC_ORIGIN: "http://evil.example" },
    target,
  );
  expect(config).toMatchObject({ enabled: true });
  expect(config).not.toHaveProperty("origin");
  // Without a trusted origin the alert is still sent, with no link.
  expect(flat(slackMessage(sample()))).not.toContain("Open job");
  expect(flat(slackMessage(sample()))).toContain("status: ready_for_review");
});

test("the summary is checked when a job is made: one plain line, 120 characters at most", () => {
  const f = open();
  const { repositoryId } = f.start().job;
  const base = { title: "t", description: "", provider: "claude" as const, workerId: null };
  const make = (slackSummary: string) => f.jobs.create({ ...base, repositoryId, slackSummary });

  expect(() => make("x".repeat(121))).toThrow();
  expect(() => make("two\nlines")).toThrow();
  expect(() => make("hidden\u202eflip")).toThrow();
  expect(() => make("x".repeat(120))).not.toThrow();
  // Empty counts as none.
  expect(make("   ").job.id).toBeTruthy();
  f.close();
});

test("a summary is never copied from the title or brief", () => {
  const f = open();
  const run = f.start();
  const db = openDatabase(f.path);
  const stored = db.prepare("SELECT slack_summary FROM jobs WHERE id = ?").get(run.job.id) as {
    slack_summary: unknown;
  };
  db.close();
  f.close();

  expect(stored.slack_summary).toBeNull();
});

test("a finished plan is announced once, as waiting for approval", async () => {
  const f = open();
  const goals = new GoalStore(f.path);
  const goal = goals.create({
    repositoryId: f.repositoryId,
    title: secretTitle,
    description: secretQuestion,
    provider: "claude",
  });
  const { calls, fetcher } = sink(200);

  f.plan();
  await deliverDue(f.outbox, on, { fetcher, policy });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.text).toContain("status: plan_ready_for_approval");
  expect(calls[0]!.text).toContain("has a plan ready for approval");
  expect(calls[0]!.text).not.toContain(secretTitle);
  expect(rows(f.path).map((row) => [row.job_id, row.status, row.state])).toEqual([
    [goal.plannerJobId, "ready", "expired"],
    [goal.plannerJobId, "done", "sent"],
  ]);

  goals.close();
  f.close();
});
