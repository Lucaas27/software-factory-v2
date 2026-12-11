import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { JobEvent } from "../../jobs/model.ts";
import { errorResponse } from "../http.ts";

/**
 * Durable job event source. `get` returns the job (or null) and its `version`, which is the latest
 * durable event sequence. `events` returns events with `sequence > after` in ascending order;
 * it may return a bounded page, and this module reads further pages until it is caught up.
 */
export interface JobEventSource {
  get(jobId: string): { version: number } | null;
  events(jobId: string, after: number): readonly JobEvent[];
}

/**
 * Re-checks that the stream's session is still valid and allowed to read the job. Return false
 * for revoked or expired sessions; throw when the check itself cannot be completed.
 */
export type Revalidate = (signal: AbortSignal) => boolean | Promise<boolean>;

export type JobEventStreamLimits = {
  maxConnections: number;
  maxConnectionsPerJob: number;
  maxBatch: number;
  maxEventBytes: number;
  maxBufferedBytes: number;
  pollIntervalMs: number;
  keepaliveMs: number;
  revalidateIntervalMs: number;
  revalidateTimeoutMs: number;
  stallTimeoutMs: number;
  maxConnectionMs: number;
  retryMs: number;
};

export type StreamEndReason = "lifetime" | "shutdown" | "unauthorized" | "unavailable" | "slow_consumer" | "internal";

export type OpenJobEventStream = {
  request: Request;
  jobId: string;
  revalidate: Revalidate;
};

type Dependencies = {
  jobs: JobEventSource;
  limits?: Partial<JobEventStreamLimits>;
  now?: () => number;
  log?: (message: string, context: Record<string, unknown>) => void;
};

const positiveInt = z.number().int().min(1);
const limitsSchema = z
  .object({
    maxConnections: positiveInt.max(1_000),
    maxConnectionsPerJob: positiveInt.max(1_000),
    maxBatch: positiveInt.max(1_000),
    maxEventBytes: positiveInt.max(1_048_576),
    maxBufferedBytes: positiveInt.max(16_777_216),
    pollIntervalMs: positiveInt.max(60_000),
    keepaliveMs: positiveInt.max(300_000),
    revalidateIntervalMs: positiveInt.max(300_000),
    revalidateTimeoutMs: positiveInt.max(60_000),
    stallTimeoutMs: positiveInt.max(600_000),
    maxConnectionMs: positiveInt.max(86_400_000),
    retryMs: positiveInt.max(600_000),
  })
  .strict();

export const DEFAULT_LIMITS: Readonly<JobEventStreamLimits> = Object.freeze({
  maxConnections: 16,
  maxConnectionsPerJob: 4,
  maxBatch: 100,
  maxEventBytes: 32_768,
  maxBufferedBytes: 65_536,
  pollIntervalMs: 250,
  keepaliveMs: 15_000,
  revalidateIntervalMs: 5_000,
  revalidateTimeoutMs: 2_000,
  stallTimeoutMs: 30_000,
  maxConnectionMs: 10 * 60_000,
  retryMs: 2_000,
});

const jobIdSchema = z.string().uuid();
const CURSOR = /^(0|[1-9][0-9]{0,15})$/;
const RETRYABLE: Record<StreamEndReason, boolean> = {
  lifetime: true,
  shutdown: true,
  unauthorized: false,
  unavailable: true,
  slow_consumer: true,
  internal: false,
};
const STREAM_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store, no-transform",
  "x-accel-buffering": "no",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

class StreamEnd extends Error {
  constructor(readonly reason: StreamEndReason) {
    super(reason);
  }
}

class Closed extends Error {}

const SHUTDOWN = Symbol("shutdown");

/**
 * Parses the replay cursor. A browser reconnect sends Last-Event-ID, which takes precedence over
 * the initial `?after=` query parameter. Returns null for malformed cursors.
 */
export function readCursor(request: Request): number | null {
  const header = request.headers.get("last-event-id");
  let raw: string | null = header;

  if (raw === null) {
    const values = new URL(request.url).searchParams.getAll("after");

    if (values.length > 1) {
      return null;
    }

    raw = values[0] ?? "0";
  }

  if (!CURSOR.test(raw)) {
    return null;
  }

  const value = Number(raw);

  return Number.isSafeInteger(value) ? value : null;
}

function isJobEvent(value: unknown): value is JobEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const event = value as Record<string, unknown>;

  return Number.isSafeInteger(event.sequence) && typeof event.type === "string" && typeof event.createdAt === "string";
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }

    const timer = setTimeout(done, ms);

    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }

    signal.addEventListener("abort", done, { once: true });
  });
}

export function createJobEventStreams({
  jobs,
  limits: overrides = {},
  now = Date.now,
  log = console.error,
}: Dependencies) {
  const limits = limitsSchema.parse({ ...DEFAULT_LIMITS, ...overrides });
  const active = new Set<AbortController>();
  const perJob = new Map<string, number>();
  const encoder = new TextEncoder();

  function release(jobId: string, controller: AbortController): void {
    if (!active.delete(controller)) {
      return;
    }

    const count = (perJob.get(jobId) ?? 1) - 1;

    if (count > 0) {
      perJob.set(jobId, count);
    } else {
      perJob.delete(jobId);
    }
  }

  async function open({ request, jobId, revalidate }: OpenJobEventStream): Promise<Response> {
    const requestId = randomUUID();

    if (!jobIdSchema.safeParse(jobId).success) {
      return errorResponse(404, "not_found", "Not found", requestId);
    }

    const cursor = readCursor(request);

    if (cursor === null) {
      return errorResponse(400, "invalid_cursor", "Invalid request", requestId);
    }

    if (request.signal.aborted) {
      return errorResponse(400, "request_closed", "Request closed", requestId);
    }

    let head: number;

    try {
      const job = jobs.get(jobId);

      if (!job) {
        return errorResponse(404, "not_found", "Not found", requestId);
      }

      if (!Number.isSafeInteger(job.version) || job.version < 0) {
        throw new Error("Invalid job version");
      }

      head = job.version;
    } catch {
      log("Job event stream unavailable", { requestId });
      return errorResponse(503, "unavailable", "Service unavailable", requestId, true);
    }

    if (cursor > head) {
      return errorResponse(409, "stale_cursor", "Event cursor is not valid; reload the job", requestId);
    }

    if (active.size >= limits.maxConnections || (perJob.get(jobId) ?? 0) >= limits.maxConnectionsPerJob) {
      const response = errorResponse(429, "too_many_streams", "Too many event streams", requestId, true);
      response.headers.set("retry-after", String(Math.ceil(limits.retryMs / 1_000)));
      return response;
    }

    const startCursor = cursor;
    const abort = new AbortController();
    active.add(abort);
    perJob.set(jobId, (perJob.get(jobId) ?? 0) + 1);

    const onRequestAbort = (): void => {
      abort.abort();
    };
    request.signal.addEventListener("abort", onRequestAbort, { once: true });

    let capacityWaiter: (() => void) | null = null;
    const wakeCapacity = (): void => {
      const waiter = capacityWaiter;
      capacityWaiter = null;
      waiter?.();
    };
    abort.signal.addEventListener("abort", wakeCapacity, { once: true });

    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          void run(controller);
        },
        pull() {
          wakeCapacity();
        },
        cancel() {
          abort.abort();
        },
      },
      {
        highWaterMark: limits.maxBufferedBytes,
        size: (chunk) => chunk.byteLength,
      },
    );

    async function waitForCapacity(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
      while (true) {
        if (abort.signal.aborted) {
          throw new Closed();
        }

        if ((controller.desiredSize ?? 0) > 0) {
          return;
        }

        const ready = new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            capacityWaiter = null;
            resolve(false);
          }, limits.stallTimeoutMs);

          capacityWaiter = () => {
            clearTimeout(timer);
            resolve(true);
          };
        });

        if (!(await ready) && !abort.signal.aborted) {
          throw new StreamEnd("slow_consumer");
        }
      }
    }

    async function write(controller: ReadableStreamDefaultController<Uint8Array>, bytes: Uint8Array): Promise<void> {
      await waitForCapacity(controller);
      controller.enqueue(bytes);
    }

    async function checkAuthorization(): Promise<void> {
      const check = new AbortController();
      const forward = (): void => {
        check.abort();
      };
      abort.signal.addEventListener("abort", forward, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        const timeout = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => {
            check.abort();
            resolve("timeout");
          }, limits.revalidateTimeoutMs);
        });
        const result = await Promise.race([Promise.resolve().then(() => revalidate(check.signal)), timeout]);

        if (abort.signal.aborted) {
          throw new Closed();
        }

        if (result === "timeout") {
          throw new StreamEnd("unavailable");
        }

        if (result !== true) {
          throw new StreamEnd("unauthorized");
        }
      } catch (error) {
        if (error instanceof StreamEnd || error instanceof Closed) {
          throw error;
        }

        log("Job event stream revalidation failed", { requestId });
        throw new StreamEnd("unavailable");
      } finally {
        clearTimeout(timer);
        abort.signal.removeEventListener("abort", forward);
      }
    }

    function readEvents(after: number): readonly JobEvent[] {
      try {
        const batch = jobs.events(jobId, after);

        if (!Array.isArray(batch)) {
          throw new Error("Invalid event batch");
        }

        return batch;
      } catch {
        log("Job event stream read failed", { requestId });
        throw new StreamEnd("unavailable");
      }
    }

    async function run(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
      const started = now();
      let lastSequence = startCursor;
      let lastWrite = started;
      let lastCheck = started;
      let endReason: StreamEndReason | null = null;

      try {
        await write(controller, encoder.encode(`retry: ${limits.retryMs}\n: connected\n\n`));

        while (true) {
          if (abort.signal.aborted) {
            throw new Closed();
          }

          if (now() - started >= limits.maxConnectionMs) {
            throw new StreamEnd("lifetime");
          }

          if (now() - lastCheck >= limits.revalidateIntervalMs) {
            await checkAuthorization();
            lastCheck = now();
          }

          const batch = readEvents(lastSequence).slice(0, limits.maxBatch);

          for (const event of batch) {
            if (!isJobEvent(event) || event.sequence <= lastSequence) {
              log("Job event stream received an invalid event order", { requestId });
              throw new StreamEnd("internal");
            }

            const data = JSON.stringify({
              sequence: event.sequence,
              type: event.type,
              data: event.data,
              createdAt: event.createdAt,
            });
            const frame = encoder.encode(`id: ${event.sequence}\ndata: ${data}\n\n`);

            if (frame.byteLength > limits.maxEventBytes) {
              log("Job event stream event exceeds the size limit", { requestId });
              throw new StreamEnd("internal");
            }

            await write(controller, frame);
            lastSequence = event.sequence;
            lastWrite = now();
          }

          if (batch.length > 0) {
            continue;
          }

          if (now() - lastWrite >= limits.keepaliveMs) {
            await write(controller, encoder.encode(": keepalive\n\n"));
            lastWrite = now();
          }

          await delay(limits.pollIntervalMs, abort.signal);
        }
      } catch (error) {
        if (error instanceof StreamEnd) {
          endReason = error.reason;
        } else if (error instanceof Closed) {
          endReason = abort.signal.reason === SHUTDOWN ? "shutdown" : null;
        } else {
          log("Job event stream failed", { requestId });
          endReason = "internal";
        }
      } finally {
        release(jobId, abort);
        request.signal.removeEventListener("abort", onRequestAbort);
        abort.signal.removeEventListener("abort", wakeCapacity);
        finish(controller, endReason);
      }
    }

    function finish(controller: ReadableStreamDefaultController<Uint8Array>, reason: StreamEndReason | null): void {
      const consumerGone = abort.signal.aborted && abort.signal.reason !== SHUTDOWN;
      abort.abort();

      try {
        // A disconnected or non-reading consumer gets no further bytes and its buffer is discarded.
        if (reason === null || consumerGone || reason === "slow_consumer") {
          controller.error(new Error("Event stream closed"));
          return;
        }

        const data = JSON.stringify({ reason, retry: RETRYABLE[reason] });
        controller.enqueue(encoder.encode(`event: end\ndata: ${data}\n\n`));
        controller.close();
      } catch {
        // The consumer already cancelled the stream.
      }
    }

    return new Response(stream, { status: 200, headers: STREAM_HEADERS });
  }

  return {
    open,
    activeConnections(): number {
      return active.size;
    },
    closeAll(): void {
      for (const controller of [...active]) {
        controller.abort(SHUTDOWN);
      }
    },
  };
}
