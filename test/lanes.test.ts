import { expect, test, vi } from "vitest";
import { runLanes } from "../src/workers/lanes.ts";

test("a lane that fails starts again without stopping the others", async () => {
  const controller = new AbortController();
  const errors: string[] = [];
  let starts = 0;
  let steady = 0;
  const forever = () => new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve()));
  const running = runLanes({
    count: () => 2,
    signal: controller.signal,
    recheckMs: 5,
    retryMs: 5,
    onError: (error) => errors.push((error as Error).message),
    async run() {
      starts += 1;

      if (starts === 1) {
        throw new Error("lost the server");
      }

      steady += 1;
      await forever();
    },
  });

  await vi.waitFor(() => expect(steady).toBe(2));
  expect(starts).toBe(3);
  expect(errors).toEqual(["lost the server"]);
  controller.abort();
  await running;
});
