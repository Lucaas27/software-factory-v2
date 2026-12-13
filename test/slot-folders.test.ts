import { afterEach, expect, test, vi } from "vitest";
import { workFolders } from "../src/workers/slot-folders.ts";

afterEach(() => vi.unstubAllEnvs());

const options = {
  dataDir: "/data",
  path: "/usr/bin:/opt/flutter/bin",
  writable: "/opt/flutter/bin/cache:/opt/sdk",
};

test("without slots, jobs work where they always did", () => {
  vi.stubEnv("FACTORY_AGENT_USER", "");

  const folders = workFolders({ ...options, slot: 1 });

  expect(folders.root).toBe("/data/worker");
  expect(folders.homes.claude).toBe("/data/worker/home/claude");
  expect(folders.path).toBe(options.path);
  expect(folders.writable).toBe(options.writable);
  expect(folders.mirrorsDir).toBeUndefined();
});

test("each slot has its own homes, checkouts, copies and Flutter", () => {
  vi.stubEnv("FACTORY_AGENT_USER", "agent");
  vi.stubEnv("FACTORY_AGENT_DIR", "/agent/work");
  vi.stubEnv("FACTORY_AGENT_SLOTS_DIR", "/agent/slots");
  vi.stubEnv("FACTORY_SHARED_DIR", "/agent/shared");

  const [first, second] = [1, 2].map((slot) => workFolders({ ...options, slot }));

  expect(first!.homes.claude).toBe("/agent/slots/agent1/work/home/claude");
  expect(second!.homes.claude).toBe("/agent/slots/agent2/work/home/claude");
  expect(second!.homes.verifier).toBe("/agent/slots/agent2/work/home/verifier");
  expect([second!.temp, second!.repositories, second!.workspaces]).toEqual([
    "/agent/slots/agent2/work/tmp",
    "/agent/slots/agent2/work/repositories",
    "/agent/slots/agent2/work/workspaces",
  ]);
  expect(second!.mirrorsDir).toBe("/agent/shared/agent2/mirrors");
  // The commit hook is the factory's and the same for every slot.
  expect(second!.hooksDir).toBe("/agent/shared");
  expect(second!.path).toBe("/usr/bin:/agent/slots/agent2/work/flutter/bin");
  expect(second!.writable).toBe("/agent/slots/agent2/work/flutter/bin/cache:/opt/sdk");
});
