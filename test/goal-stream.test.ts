import { expect, test } from "vitest";
import { createGoalStreams } from "../src/server/events/goal-stream.ts";

const id = "11111111-1111-4111-8111-111111111111";

async function readAll(response: Response): Promise<string> {
  return await new Response(response.body).text();
}

test("sends a frame when the goal changes and ends when it is gone", async () => {
  const snapshots: (string | null)[] = ['{"v":1}', '{"v":1}', '{"v":2}', null];
  let call = 0;
  const streams = createGoalStreams({
    source: { snapshot: () => snapshots[Math.min(call++, snapshots.length - 1)] },
    limits: { pollIntervalMs: 1 },
  });
  const response = streams.open(new Request("https://f.example/s"), id, () => true);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const text = await readAll(response);
  expect(text.match(/event: goal/g)).toHaveLength(2);
  expect(text).toContain('data: {"v":2}');
  expect(text).toContain('event: end\ndata: {"reason":"gone"}');
  expect(streams.activeConnections()).toBe(0);
});

test("refuses unknown goals, bad ids and too many streams, and stops when the session ends", async () => {
  const streams = createGoalStreams({
    source: { snapshot: (goalId) => (goalId === id ? "{}" : null) },
    limits: { pollIntervalMs: 1, revalidateIntervalMs: 1, maxConnections: 1 },
  });
  expect(streams.open(new Request("https://f.example/s"), "nope", () => true).status).toBe(404);
  expect(
    streams.open(new Request("https://f.example/s"), "22222222-2222-4222-8222-222222222222", () => true).status,
  ).toBe(404);

  let allowed = true;
  const first = streams.open(new Request("https://f.example/s"), id, () => allowed);
  expect(streams.open(new Request("https://f.example/s"), id, () => true).status).toBe(429);
  allowed = false;
  expect(await readAll(first)).toContain('"reason":"unauthorized"');
});
