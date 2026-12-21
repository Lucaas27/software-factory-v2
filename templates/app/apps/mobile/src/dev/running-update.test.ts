import { getLatestUpdate, type RunningInfo, runningLines, type UpdatesApi } from "./running-update";

const update: RunningInfo = {
  enabled: true,
  isEmbeddedLaunch: false,
  updateId: "5e93250a-3dc2-4ed0-b893-32d26cf6b393",
  createdAt: new Date("2026-12-21T17:48:22Z"),
  channel: "staging",
  runtimeVersion: "60f1ea5c6fa2805735f06288ecd5256798ca36ce",
};
const when = (date: Date) => date.toISOString();

test("a downloaded update shows its short ID, when it was published, the channel and the runtime", () => {
  expect(runningLines(update, when)).toEqual([
    "Running: update 5e93250a",
    "Published: 2026-12-21T17:48:22.000Z",
    "Channel: staging",
    "Runtime: 60f1ea5c",
  ]);
});

test("the version the build came with says so", () => {
  expect(runningLines({ ...update, isEmbeddedLaunch: true }, when)[0]).toBe("Running: built-in version");
});

test("missing values are left out", () => {
  expect(runningLines({ ...update, createdAt: null, channel: null, runtimeVersion: null }, when)).toEqual([
    "Running: update 5e93250a",
  ]);
});

test("where updates are off (local dev server, web) it says so and nothing else", () => {
  expect(runningLines({ ...update, enabled: false }, when)).toEqual([
    "Updates are off here (local dev server or web).",
  ]);
});

function fakeApi(isAvailable: boolean, fail?: Error) {
  const calls: string[] = [];
  const api: UpdatesApi = {
    async checkForUpdateAsync() {
      calls.push("check");
      if (fail) throw fail;
      return { isAvailable };
    },
    async fetchUpdateAsync() {
      calls.push("fetch");
      return {};
    },
    async reloadAsync() {
      calls.push("reload");
    },
  };
  return { api, calls };
}

test("with nothing newer it says so and does not restart", async () => {
  const { api, calls } = fakeApi(false);
  expect(await getLatestUpdate(api)).toBe("You have the latest update.");
  expect(calls).toEqual(["check"]);
});

test("with a newer update it downloads it and restarts the app", async () => {
  const { api, calls } = fakeApi(true);
  expect(await getLatestUpdate(api)).toBe("Restarting with the latest update…");
  expect(calls).toEqual(["check", "fetch", "reload"]);
});

test("a failure is shown, not thrown", async () => {
  const { api } = fakeApi(true, new Error("network down"));
  expect(await getLatestUpdate(api)).toBe("Could not get the update: network down");
});
