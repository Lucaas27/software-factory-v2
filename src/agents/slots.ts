// Each job that runs at once has a slot: a user and a folder of its own, so it cannot reach another job's files or
// processes. Set FACTORY_AGENT_SLOTS_DIR to the folder that holds them. Without it, every job runs as the one agent
// user.
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** How many slots there are. The image has a user for each. */
export const slotCount = 32;
/** The last slot is the lead agent's own, so its runs never wait for a build and no build waits for them. */
export const leadSlot = slotCount;
/** The highest number of jobs that can run at once. */
export const maxConcurrentJobs = slotCount - 1;
const slotName = /^agent([1-9]|[12][0-9]|3[0-2])$/;

export function slotsDirectory(): string | undefined {
  return process.env.FACTORY_AGENT_USER ? process.env.FACTORY_AGENT_SLOTS_DIR || undefined : undefined;
}

export function slotUser(n: number): string {
  return `agent${n}`;
}

/** The slot's user, its folder, and where the factory keeps the copies of repositories only that slot may read. */
export function slotPaths(n: number): { user: string; root: string; shared: string } | undefined {
  const directory = slotsDirectory();
  const shared = process.env.FACTORY_SHARED_DIR;

  if (!directory || !shared) {
    return undefined;
  }

  const user = slotUser(n);

  // The folder above is root's and only the slot and the factory can enter it, whatever a job does with its own.
  return { user, root: join(directory, user, "work"), shared: join(shared, user) };
}

/** The user of the slot whose folder holds `path`. */
export function slotUserOf(path: string): string | undefined {
  const directory = slotsDirectory();

  if (!directory) {
    return undefined;
  }

  const difference = relative(resolve(directory), resolve(path));
  const first = difference.split(sep)[0] ?? "";

  return !isAbsolute(difference) && slotName.test(first) ? first : undefined;
}
