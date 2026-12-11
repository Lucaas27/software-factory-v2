import { randomUUID } from "node:crypto";
import { z } from "zod";
import { errorResponse } from "../http.ts";

/**
 * Live view of one goal for its page: the goal, its latest plan and its chat. The source returns a
 * JSON snapshot (or null when the goal is gone); a frame is sent whenever the snapshot changes.
 */
export interface GoalSnapshotSource {
  snapshot(goalId: string): string | null;
}

export type GoalStreamLimits = {
  maxConnections: number;
  pollIntervalMs: number;
  keepaliveMs: number;
  revalidateIntervalMs: number;
  maxConnectionMs: number;
  maxFrameBytes: number;
  retryMs: number;
};

export const GOAL_STREAM_LIMITS: Readonly<GoalStreamLimits> = Object.freeze({
  maxConnections: 8,
  pollIntervalMs: 1_000,
  keepaliveMs: 15_000,
  revalidateIntervalMs: 5_000,
  maxConnectionMs: 10 * 60_000,
  maxFrameBytes: 512_000,
  retryMs: 2_000,
});

const HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store, no-transform",
  "x-accel-buffering": "no",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

function wait(ms: number, signal: AbortSignal): Promise<void> {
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

export function createGoalStreams({
  source,
  limits: overrides = {},
  now = Date.now,
}: {
  source: GoalSnapshotSource;
  limits?: Partial<GoalStreamLimits>;
  now?: () => number;
}) {
  const limits = { ...GOAL_STREAM_LIMITS, ...overrides };
  const active = new Set<AbortController>();
  const encoder = new TextEncoder();

  function open(request: Request, goalId: string, revalidate: () => boolean): Response {
    const requestId = randomUUID();

    if (!z.string().uuid().safeParse(goalId).success) {
      return errorResponse(404, "not_found", "Not found", requestId);
    }

    let first: string | null;

    try {
      first = source.snapshot(goalId);
    } catch {
      return errorResponse(503, "unavailable", "Service unavailable", requestId, true);
    }

    if (first === null) {
      return errorResponse(404, "not_found", "Not found", requestId);
    }

    if (active.size >= limits.maxConnections) {
      const response = errorResponse(429, "too_many_streams", "Too many event streams", requestId, true);
      response.headers.set("retry-after", String(Math.ceil(limits.retryMs / 1_000)));
      return response;
    }

    const abort = new AbortController();
    active.add(abort);
    const stop = (): void => abort.abort();
    request.signal.addEventListener("abort", stop, { once: true });

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        void run(controller, first);
      },
      cancel() {
        abort.abort();
      },
    });

    async function run(controller: ReadableStreamDefaultController<Uint8Array>, initial: string): Promise<void> {
      const started = now();
      let last = "";
      let lastWrite = started;
      let lastCheck = started;
      let end: string | null = null;
      let next: string | null = initial;

      try {
        controller.enqueue(encoder.encode(`retry: ${limits.retryMs}\n: connected\n\n`));

        while (!abort.signal.aborted) {
          if (now() - started >= limits.maxConnectionMs) {
            end = "lifetime";
            break;
          }

          if (now() - lastCheck >= limits.revalidateIntervalMs) {
            if (!revalidate()) {
              end = "unauthorized";
              break;
            }

            lastCheck = now();
          }

          if (next === null) {
            end = "gone";
            break;
          }

          if (next !== last) {
            const frame = encoder.encode(`event: goal\ndata: ${next}\n\n`);

            if (frame.byteLength > limits.maxFrameBytes) {
              end = "too_large";
              break;
            }

            controller.enqueue(frame);
            last = next;
            lastWrite = now();
          } else if (now() - lastWrite >= limits.keepaliveMs) {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
            lastWrite = now();
          }

          await wait(limits.pollIntervalMs, abort.signal);

          if (abort.signal.aborted) {
            break;
          }

          next = source.snapshot(goalId);
        }
      } catch {
        end = "unavailable";
      } finally {
        active.delete(abort);
        request.signal.removeEventListener("abort", stop);

        try {
          if (end !== null && !request.signal.aborted) {
            controller.enqueue(encoder.encode(`event: end\ndata: ${JSON.stringify({ reason: end })}\n\n`));
            controller.close();
          } else {
            controller.error(new Error("Event stream closed"));
          }
        } catch {
          // The reader already went away.
        }
      }
    }

    return new Response(stream, { status: 200, headers: HEADERS });
  }

  return {
    open,
    activeConnections(): number {
      return active.size;
    },
  };
}
