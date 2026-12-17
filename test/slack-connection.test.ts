import { afterEach, expect, test } from "vitest";
import { createSlackChat } from "../src/server/slack-chat.ts";
import { SlackSocket, type SocketLike } from "../src/slack/socket.ts";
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

function fakeSocket() {
  const listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
  const sent: string[] = [];
  const socket: SocketLike = {
    send: (data) => void sent.push(data),
    close: () => {},
    addEventListener: (type, listener) => void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
  };
  const emit = (type: string, data?: unknown) => {
    for (const listener of listeners.get(type) ?? []) {
      listener({ data: data === undefined ? undefined : JSON.stringify(data) });
    }
  };

  return { socket, sent, emit };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("an event is acknowledged and handed on", async () => {
  const fake = fakeSocket();
  const seen: unknown[] = [];
  const socket = new SlackSocket({
    appToken: "xapp-test",
    url: async () => "wss://example.test/link",
    onEnvelope: async (envelope) => void seen.push(envelope),
    onProblem: () => {},
    open: () => fake.socket,
  });
  await socket.ensure();
  fake.emit("message", { type: "events_api", envelope_id: "e1", payload: {} });
  await settle();
  expect(fake.sent).toEqual(['{"envelope_id":"e1"}']);
  expect(seen).toHaveLength(1);
});

test("a connection Slack ends is opened again, and a broken one only after a wait", async () => {
  let now = 1_000_000;
  let opened = 0;
  let fake = fakeSocket();
  const socket = new SlackSocket({
    appToken: "xapp-test",
    url: async () => "wss://example.test/link",
    onEnvelope: async () => {},
    onProblem: () => {},
    open: () => {
      opened++;
      fake = fakeSocket();
      return fake.socket;
    },
    now: () => now,
  });
  await socket.ensure();
  await socket.ensure();
  expect(opened).toBe(1);
  fake.emit("message", { type: "disconnect" });
  await socket.ensure();
  expect(opened).toBe(2);
  fake.emit("close");
  await socket.ensure();
  expect(opened).toBe(2);
  now += 6_000;
  await socket.ensure();
  expect(opened).toBe(3);
});

function chat(answer: (method: string, body: Record<string, unknown>) => object) {
  const f = openLead();
  const secretKey = Buffer.alloc(32, 7);
  const slack = new SlackStore(f.path);
  const tokens = new TokenStore(f.path, { secretKey });
  const calls: { method: string; token: string; body: Record<string, unknown> }[] = [];
  let fake = fakeSocket();
  const running = createSlackChat(f.path, {
    secretKey,
    origin: "https://factory.example",
    open: () => {
      fake = fakeSocket();
      return fake.socket;
    },
    fetcher: async (url, init) => {
      const method = url.replace("https://slack.com/api/", "");
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const token = new Headers(init.headers).get("authorization") ?? "";
      calls.push({ method, token, body });

      return Response.json(answer(method, body));
    },
  });
  closing.push(() => {
    running.close();
    slack.close();
    tokens.close();
  });

  return { ...f, slack, tokens, calls, running, socket: () => fake };
}

const working = (method: string) =>
  method === "apps.connections.open"
    ? { ok: true, url: "wss://example.test/link" }
    : { ok: true, channel: "D1", ts: "1.1" };

test("nothing is sent before the owner and both tokens are saved", async () => {
  const f = chat(working);
  const job = f.job();
  f.delivered(job.id);
  f.lead.ask({ subject: { jobId: job.id }, kind: "review", question: "May I?", reason: "r" });
  await f.running.run();
  f.tokens.set("slack_bot", "xoxb-test-value");
  f.slack.setOwner("U0OWNER");
  await f.running.run();
  expect(f.calls).toEqual([]);
});

test("what waits is sent to the owner once, answered from Slack, then marked", async () => {
  const f = chat(working);
  f.tokens.set("slack_bot", "xoxb-test-value");
  f.tokens.set("slack_app", "xapp-test-value");
  f.slack.setOwner("U0OWNER");
  const job = f.job();
  f.delivered(job.id);
  const id = f.lead.ask({ subject: { jobId: job.id }, kind: "review", question: "May I?", reason: "r" });
  await f.running.run();
  await f.running.run();
  const posts = f.calls.filter((call) => call.method === "chat.postMessage");
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ token: "Bearer xoxb-test-value", body: { channel: "U0OWNER" } });

  f.socket().emit("message", {
    type: "events_api",
    envelope_id: "e1",
    payload: {
      event_id: "Ev1",
      event: {
        type: "message",
        channel_type: "im",
        channel: "D1",
        user: "U0OWNER",
        text: "Go on",
        ts: "2.2",
        thread_ts: "1.1",
      },
    },
  });
  await settle();
  expect(f.lead.item(id)).toMatchObject({ state: "replied", reply: "Go on" });

  await f.running.run();
  expect(f.calls.filter((call) => call.method === "chat.update")).toMatchObject([
    { body: { channel: "D1", ts: "1.1" } },
  ]);
  await f.running.run();
  expect(f.calls.filter((call) => call.method === "chat.update")).toHaveLength(1);
});

test("what Slack refuses is kept for Settings to show, and sent again later", async () => {
  let refuse = true;
  const f = chat((method) =>
    method === "chat.postMessage" && refuse ? { ok: false, error: "invalid_auth" } : working(method),
  );
  f.tokens.set("slack_bot", "xoxb-test-value");
  f.tokens.set("slack_app", "xapp-test-value");
  f.slack.setOwner("U0OWNER");
  const job = f.job();
  f.delivered(job.id);
  f.lead.ask({ subject: { jobId: job.id }, kind: "review", question: "May I?", reason: "r" });
  await f.running.run();
  expect(f.slack.problem()).toBe("invalid_auth");
  refuse = false;
  await f.running.run();
  expect(f.slack.unposted()).toEqual([]);
});

test("a connection that has gone quiet for good is replaced after half an hour", async () => {
  let now = 1_000_000;
  let opened = 0;
  const socket = new SlackSocket({
    appToken: "xapp-test",
    url: async () => "wss://example.test/link",
    onEnvelope: async () => {},
    onProblem: () => {},
    open: () => {
      opened++;
      return fakeSocket().socket;
    },
    now: () => now,
  });
  await socket.ensure();
  now += 29 * 60_000;
  await socket.ensure();
  expect(opened).toBe(1);
  now += 2 * 60_000;
  await socket.ensure();
  expect(opened).toBe(2);
});

function twoItems(f: ReturnType<typeof chat>) {
  f.tokens.set("slack_bot", "xoxb-test-value");
  f.tokens.set("slack_app", "xapp-test-value");
  f.slack.setOwner("U0OWNER");

  return ["First?", "Second?"].map((question) => {
    f.clock.now += 1_000;
    const job = f.job();
    f.delivered(job.id);
    return f.lead.ask({ subject: { jobId: job.id }, kind: "review", question, reason: "r" });
  });
}

test("a message Slack will never take does not hold up the others", async () => {
  const f = chat((method, body) =>
    method === "chat.postMessage" && JSON.stringify(body).includes("First?")
      ? { ok: false, error: "invalid_blocks" }
      : working(method),
  );
  twoItems(f);
  await f.running.run();
  expect(f.calls.filter((call) => JSON.stringify(call.body).includes("Second?"))).toHaveLength(1);
  await f.running.run();
  expect(f.calls.filter((call) => JSON.stringify(call.body).includes("First?"))).toHaveLength(1);
});

test("a message Slack will not let us change does not hold up the others", async () => {
  let posted = 0;
  const f = chat((method, body) => {
    if (method === "chat.postMessage") {
      return { ok: true, channel: "D1", ts: `${++posted}.1` };
    }
    if (method === "chat.update" && body.ts === "1.1") {
      return { ok: false, error: "cant_update_message" };
    }
    return working(method);
  });
  const ids = twoItems(f);
  await f.running.run();
  for (const id of ids) {
    f.lead.reply(id, "ok");
  }
  await f.running.run();
  expect(f.slack.settled()).toEqual([]);
});

test("sending that works does not hide a connection that does not", async () => {
  const f = chat((method) =>
    method === "apps.connections.open" ? { ok: false, error: "invalid_auth" } : working(method),
  );
  twoItems(f);
  await f.running.run();
  expect(f.slack.problem()).toBe("invalid_auth");
});
