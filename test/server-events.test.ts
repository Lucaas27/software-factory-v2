import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { JobEvent } from "../src/jobs/model.ts";
import {
  createJobEventStreams,
  type JobEventSource,
  type JobEventStreamLimits,
} from "../src/server/events/job-stream.ts";
import { JobStore } from "../src/storage/jobs.ts";

const FAST: Partial<JobEventStreamLimits> = {
  pollIntervalMs: 5,
  keepaliveMs: 60_000,
  revalidateIntervalMs: 60_000,
  stallTimeoutMs: 2_000,
};

let dir: string;
let store: JobStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-events-"));
  store = new JobStore(join(dir, "factory.sqlite"));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function createJob(): string {
  return store.create({
    repositoryId: "github:owner/repo",
    title: "Job",
    description: "",
    provider: "claude",
    workerId: null,
  }).job.id;
}

function request(jobId: string, options: { after?: string; lastEventId?: string; signal?: AbortSignal } = {}) {
  const url = new URL(`https://factory.example/api/v1/jobs/${jobId}/events`);

  if (options.after !== undefined) {
    url.searchParams.set("after", options.after);
  }

  return new Request(url, {
    headers: options.lastEventId === undefined ? {} : { "last-event-id": options.lastEventId },
    signal: options.signal,
  });
}

type Frame = { id?: string; event?: string; data?: string; comment?: string };

class SseReader {
  private buffer = "";
  private readonly decoder = new TextDecoder();
  readonly frames: Frame[] = [];

  constructor(readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async until(predicate: (frames: Frame[]) => boolean, timeoutMs = 2_000): Promise<Frame[]> {
    const deadline = Date.now() + timeoutMs;

    while (!predicate(this.frames)) {
      const remaining = deadline - Date.now();

      if (remaining <= 0) {
        throw new Error(`Timed out; frames: ${JSON.stringify(this.frames)}`);
      }

      const result = await Promise.race([
        this.reader.read(),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), remaining)),
      ]);

      if (result === "timeout") {
        continue;
      }

      if (result.done) {
        if (!predicate(this.frames)) {
          throw new Error(`Stream ended; frames: ${JSON.stringify(this.frames)}`);
        }

        break;
      }

      this.buffer += this.decoder.decode(result.value, { stream: true });
      let index = this.buffer.indexOf("\n\n");

      while (index >= 0) {
        this.frames.push(parse(this.buffer.slice(0, index)));
        this.buffer = this.buffer.slice(index + 2);
        index = this.buffer.indexOf("\n\n");
      }
    }

    return this.frames;
  }

  events(): JobEvent[] {
    return this.frames.filter((frame) => frame.id !== undefined).map((frame) => JSON.parse(frame.data ?? "null"));
  }

  end(): { reason: string; retry: boolean } | undefined {
    const frame = this.frames.find((value) => value.event === "end");
    return frame ? JSON.parse(frame.data ?? "null") : undefined;
  }
}

function parse(block: string): Frame {
  const frame: Frame = {};

  for (const line of block.split("\n")) {
    if (line.startsWith(":")) {
      frame.comment = line.slice(1).trim();
    } else if (line.startsWith("id: ")) {
      frame.id = line.slice(4);
    } else if (line.startsWith("event: ")) {
      frame.event = line.slice(7);
    } else if (line.startsWith("data: ")) {
      frame.data = line.slice(6);
    }
  }

  return frame;
}

function sse(response: Response): SseReader {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("no-store, no-transform");

  return new SseReader(response.body!.getReader());
}

async function eventually(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("Condition not met");
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const allow = () => true;

test("replays durable events after the cursor, preferring Last-Event-ID, then streams live additions", async () => {
  const jobId = createJob();
  store.transition(jobId, 1, "stopped");
  store.transition(jobId, 2, "queued");
  const streams = createJobEventStreams({ jobs: store, limits: FAST });

  const first = sse(await streams.open({ request: request(jobId), jobId, revalidate: allow }));
  await first.until(() => first.events().length === 3);
  expect(first.frames[0].comment).toBe("connected");
  expect(first.events().map((event) => event.sequence)).toEqual([1, 2, 3]);
  expect(first.frames.filter((frame) => frame.id).map((frame) => frame.id)).toEqual(["1", "2", "3"]);
  expect(first.events()[1]).toMatchObject({ type: "state_changed", data: { from: "queued", to: "stopped" } });

  store.transition(jobId, 3, "claimed");
  await first.until(() => first.events().length === 4);
  expect(first.events()[3]).toMatchObject({ sequence: 4, data: { from: "queued", to: "claimed" } });
  await first.reader.cancel();

  const resumed = sse(
    await streams.open({
      request: request(jobId, { after: "1", lastEventId: "3" }),
      jobId,
      revalidate: allow,
    }),
  );
  await resumed.until(() => resumed.events().length === 1);
  expect(resumed.events()[0].sequence).toBe(4);

  const fromQuery = sse(await streams.open({ request: request(jobId, { after: "2" }), jobId, revalidate: allow }));
  await fromQuery.until(() => fromQuery.events().length === 2);
  expect(fromQuery.events().map((event) => event.sequence)).toEqual([3, 4]);

  streams.closeAll();
  await eventually(() => streams.activeConnections() === 0);
});

test("pages bounded batches in order and ends explicitly on out-of-order data", async () => {
  const jobId = randomUUID();
  const all: JobEvent[] = Array.from({ length: 250 }, (_, index) => ({
    sequence: index + 1,
    type: "state_changed",
    data: { from: "queued", to: "stopped" },
    createdAt: new Date(0).toISOString(),
  }));
  const reads: number[] = [];
  const source: JobEventSource = {
    get: () => ({ version: 250 }),
    events: (_id, after) => {
      const page = all.filter((event) => event.sequence > after).slice(0, 100);
      reads.push(page.length);
      return page;
    },
  };
  const streams = createJobEventStreams({ jobs: source, limits: { ...FAST, maxBatch: 40 }, log: () => {} });
  const reader = sse(await streams.open({ request: request(jobId), jobId, revalidate: allow }));
  await reader.until(() => reader.events().length === 250);
  expect(reader.events().map((event) => event.sequence)).toEqual(all.map((event) => event.sequence));
  expect(reads.slice(0, 2)).toEqual([100, 100]);
  await reader.reader.cancel();

  const broken: JobEventSource = {
    get: () => ({ version: 2 }),
    events: () => [all[1], all[0]],
  };
  const brokenStreams = createJobEventStreams({ jobs: broken, limits: FAST, log: () => {} });
  const failed = sse(await brokenStreams.open({ request: request(jobId), jobId, revalidate: allow }));
  await failed.until((frames) => frames.some((frame) => frame.event === "end"));
  expect(failed.end()).toEqual({ reason: "internal", retry: false });
  expect(failed.events().map((event) => event.sequence)).toEqual([2]);
  expect(brokenStreams.activeConnections()).toBe(0);
});

test("revalidates sessions periodically and ends revoked, failing or slow checks", async () => {
  const jobId = createJob();
  let allowed = true;
  let checks = 0;
  const streams = createJobEventStreams({
    jobs: store,
    limits: { ...FAST, revalidateIntervalMs: 20, revalidateTimeoutMs: 50 },
    log: () => {},
  });
  const revoked = sse(
    await streams.open({
      request: request(jobId),
      jobId,
      revalidate: () => {
        checks++;
        return allowed;
      },
    }),
  );
  await revoked.until(() => revoked.events().length === 1);
  await eventually(() => checks >= 2);
  allowed = false;
  store.transition(jobId, 1, "stopped");
  await revoked.until((frames) => frames.some((frame) => frame.event === "end"));
  expect(revoked.end()).toEqual({ reason: "unauthorized", retry: false });
  expect(streams.activeConnections()).toBe(0);

  const throwing = sse(
    await streams.open({
      request: request(jobId),
      jobId,
      revalidate: async () => {
        throw new Error("session store secret detail");
      },
    }),
  );
  await throwing.until((frames) => frames.some((frame) => frame.event === "end"));
  expect(throwing.end()).toEqual({ reason: "unavailable", retry: true });
  expect(JSON.stringify(throwing.frames)).not.toContain("secret");

  let aborted = false;
  const hanging = sse(
    await streams.open({
      request: request(jobId),
      jobId,
      revalidate: (signal) =>
        new Promise<boolean>(() => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
        }),
    }),
  );
  await hanging.until((frames) => frames.some((frame) => frame.event === "end"));
  expect(hanging.end()).toEqual({ reason: "unavailable", retry: true });
  expect(aborted).toBe(true);
  expect(streams.activeConnections()).toBe(0);
});

test("returns generic HTTP errors for invalid or unavailable inputs", async () => {
  const jobId = createJob();
  const logged: unknown[] = [];
  const streams = createJobEventStreams({ jobs: store, limits: FAST, log: (...args) => logged.push(args) });
  const open = (value: string, options: Parameters<typeof request>[1] = {}) =>
    streams.open({
      request: request(value, options),
      jobId: value,
      revalidate: allow,
    });

  expect((await open("not-a-uuid")).status).toBe(404);
  expect((await open(randomUUID())).status).toBe(404);

  for (const cursor of ["-1", "01", "1.5", "abc", "99999999999999999"]) {
    expect((await open(jobId, { after: cursor })).status).toBe(400);
  }

  expect((await open(jobId, { lastEventId: "x", after: "0" })).status).toBe(400);
  expect((await open(jobId, { after: "2" })).status).toBe(409);

  const failing = createJobEventStreams({
    jobs: {
      get: () => {
        throw new Error("SQLITE_BUSY at /srv/secret/path");
      },
      events: () => [],
    },
    log: (...args) => logged.push(args),
  });
  const unavailable = await failing.open({ request: request(jobId), jobId, revalidate: allow });
  expect(unavailable.status).toBe(503);
  const body = await unavailable.text();
  expect(body).not.toContain("SQLITE");
  expect(JSON.parse(body).error).toMatchObject({ code: "unavailable", retryable: true });
  expect(JSON.stringify(logged)).not.toContain("SQLITE");
  expect(streams.activeConnections()).toBe(0);

  expect(() => createJobEventStreams({ jobs: store, limits: { maxBatch: 0 } })).toThrow();
});

test("enforces connection limits and releases slots on disconnect and cancel", async () => {
  const jobA = createJob();
  const jobB = createJob();
  const streams = createJobEventStreams({
    jobs: store,
    limits: { ...FAST, maxConnections: 2, maxConnectionsPerJob: 1 },
  });
  const disconnect = new AbortController();
  const a = sse(
    await streams.open({
      request: request(jobA, { signal: disconnect.signal }),
      jobId: jobA,
      revalidate: allow,
    }),
  );
  await a.until(() => a.events().length === 1);

  const sameJob = await streams.open({ request: request(jobA), jobId: jobA, revalidate: allow });
  expect(sameJob.status).toBe(429);
  expect(sameJob.headers.get("retry-after")).toBe("2");

  const b = sse(await streams.open({ request: request(jobB), jobId: jobB, revalidate: allow }));
  await b.until(() => b.events().length === 1);
  expect(streams.activeConnections()).toBe(2);

  const third = createJob();
  expect((await streams.open({ request: request(third), jobId: third, revalidate: allow })).status).toBe(429);

  disconnect.abort();
  await eventually(() => streams.activeConnections() === 1);
  await expect(a.reader.read()).rejects.toThrow();

  await b.reader.cancel();
  await eventually(() => streams.activeConnections() === 0);

  const again = sse(await streams.open({ request: request(jobA), jobId: jobA, revalidate: allow }));
  await again.until(() => again.events().length === 1);
  streams.closeAll();
  await again.until((frames) => frames.some((frame) => frame.event === "end"));
  expect(again.end()).toEqual({ reason: "shutdown", retry: true });
  expect(streams.activeConnections()).toBe(0);
});

test("applies backpressure, drops stalled consumers, sends keepalives and bounds lifetime", async () => {
  const jobId = randomUUID();
  const events: JobEvent[] = Array.from({ length: 500 }, (_, index) => ({
    sequence: index + 1,
    type: "created",
    data: null,
    createdAt: new Date(0).toISOString(),
  }));
  let delivered = 0;
  const source: JobEventSource = {
    get: () => ({ version: 500 }),
    events: (_id, after) => {
      const page = events.filter((event) => event.sequence > after).slice(0, 100);
      delivered = Math.max(delivered, page.at(-1)?.sequence ?? delivered);
      return page;
    },
  };
  const stalled = createJobEventStreams({
    jobs: source,
    limits: { ...FAST, maxBufferedBytes: 1_024, stallTimeoutMs: 50 },
  });
  const unread = await stalled.open({ request: request(jobId), jobId, revalidate: allow });
  expect(unread.status).toBe(200);
  await eventually(() => stalled.activeConnections() === 0);
  expect(delivered).toBeLessThanOrEqual(100);
  await expect(unread.body!.getReader().read()).rejects.toThrow();

  const quietId = createJob();
  const quiet = createJobEventStreams({ jobs: store, limits: { ...FAST, keepaliveMs: 20, maxConnectionMs: 150 } });
  const reader = sse(
    await quiet.open({
      request: request(quietId, { after: "1" }),
      jobId: quietId,
      revalidate: allow,
    }),
  );
  await reader.until((frames) => frames.some((frame) => frame.comment === "keepalive"));
  await reader.until((frames) => frames.some((frame) => frame.event === "end"));
  expect(reader.end()).toEqual({ reason: "lifetime", retry: true });
  expect(reader.frames[0].comment).toBe("connected");
  expect(quiet.activeConnections()).toBe(0);
});
