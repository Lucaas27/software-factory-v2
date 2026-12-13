import { setTimeout as sleep } from "node:timers/promises";

/**
 * Keeps `count()` copies of a one-job-at-a-time loop running, so that many jobs can run at once. More are started
 * when the count rises. None is stopped when it falls, because that could cut off a job: the server hands out no more
 * than its limit, so the extra ones stay idle. A copy that fails starts again without disturbing the others.
 */
export async function runLanes(options: {
  count: () => number;
  /** `lane` is its number, from 1. It keeps it when it starts again. */
  run: (lane: number) => Promise<void>;
  signal: AbortSignal;
  recheckMs: number;
  retryMs: number;
  onError: (error: unknown) => void;
}): Promise<void> {
  const lanes: Promise<void>[] = [];
  const pause = (milliseconds: number) => sleep(milliseconds, undefined, { signal: options.signal }).catch(() => {});
  const lane = async (number: number) => {
    while (!options.signal.aborted) {
      try {
        await options.run(number);
      } catch (error) {
        options.onError(error);
      }

      if (!options.signal.aborted) {
        await pause(options.retryMs);
      }
    }
  };

  while (!options.signal.aborted) {
    while (lanes.length < options.count()) {
      lanes.push(lane(lanes.length + 1));
    }

    await pause(options.recheckMs);
  }

  await Promise.all(lanes);
}
