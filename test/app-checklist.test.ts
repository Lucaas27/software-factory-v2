import { expect, test } from "vitest";
import {
  appChecklist,
  type ChecklistGithub,
  type ChecklistStore,
  type ChecklistWatching,
} from "../src/releases/app-checklist.ts";
import { CloudflareReadError } from "../src/releases/cloudflare-read.ts";
import { ExpoReadError } from "../src/releases/expo-read.ts";
import { ReleasePublishError } from "../src/releases/github.ts";
import { ActionsSecretError } from "../src/scm/github-secrets.ts";
import type { ProductionRelease } from "../src/storage/app-production.ts";
import { actionsSecretNames } from "../src/storage/tokens.ts";

const repository = { id: "r1", owner: "acme", name: "shop", defaultBranch: "main" };
const sha = (c: string) => c.repeat(40);
const bot = (id: number, body: string) => ({ id, author: "github-actions[bot]", bot: true, body });
const staging = (ok: boolean, reason?: string) =>
  `<!-- factory-release ${JSON.stringify({ kind: "update", ok, ...(reason ? { reason } : {}) })} -->`;
const production = (step: string, ok: boolean, reason?: string, version?: string) =>
  `<!-- factory-production ${JSON.stringify({ step, ok, ...(reason ? { reason } : {}), ...(version ? { version } : {}) })} -->`;
const allSecrets = Object.values(actionsSecretNames);
const required = ["CLOUDFLARE_API_TOKEN", "EXPO_TOKEN"];
const asc = ["APP_STORE_CONNECT_KEY", "APP_STORE_CONNECT_KEY_ID", "APP_STORE_CONNECT_ISSUER"];

function release(over: Partial<ProductionRelease>): ProductionRelease {
  return {
    id: "p1",
    repositoryId: "r1",
    goalId: "g",
    sha: sha("1"),
    version: "1.2.0",
    notes: "",
    databaseChange: "none",
    state: "proposed",
    proposedAt: "2026-12-18T10:00:00.000Z",
    tappedAt: null,
    finishedAt: null,
    kind: null,
    deployed: null,
    bookmark: null,
    bookmarkAt: null,
    reason: null,
    restoreState: "none",
    restoreStartedAt: null,
    restoreAfter: 0,
    ...over,
  };
}

function world(
  over: {
    secrets?: string[] | Error;
    config?: string | Error;
    run?: { status: string; conclusion: string | null } | null | Error;
    comments?: Record<string, ReturnType<typeof bot>[]>;
    commits?: string[] | Error;
    setup?: Partial<ReturnType<ChecklistStore["production"]>>;
    latest?: ProductionRelease | null;
    watching?: Partial<ChecklistWatching>;
  } = {},
) {
  const calls: string[] = [];
  const pick = <T>(value: T | Error): T => {
    if (value instanceof Error) throw value;
    return value;
  };
  const github: ChecklistGithub = {
    secretNames: async () => {
      calls.push("secrets");
      return pick(over.secrets ?? allSecrets);
    },
    recentCommits: async () => {
      calls.push("commits");
      return pick(over.commits ?? [sha("a")]).map((value) => ({ sha: value }));
    },
    file: async () => {
      calls.push("file");
      return pick(over.config ?? "projectId: 'abc-123'");
    },
    latestRun: async () => {
      calls.push("run");
      return pick(over.run === undefined ? { status: "completed", conclusion: "success" } : over.run);
    },
    comments: async (_o, _n, commit) => {
      calls.push(`comments:${commit}`);
      return over.comments?.[commit] ?? [];
    },
  };
  const store: ChecklistStore = {
    production: () => ({
      setupState: "none",
      setupSha: null,
      setupStartedAt: null,
      setupAfter: 0,
      apiUrl: null,
      webUrl: null,
      databaseId: null,
      ...over.setup,
    }),
    latestRelease: () => over.latest ?? null,
  };
  const watching: ChecklistWatching = {
    cloudflare: async () => "acct",
    expo: async () => ({ builds: 1 }),
    reviewContact: () => '{"firstName":"A","lastName":"B","phone":"1","email":"a@b.c"}',
    uptime: () => ({ failures: 0, downSince: null, announcedDown: false, checkedAt: 1 }),
    ...over.watching,
  };
  return {
    github,
    store,
    calls,
    watching,
    run: () => appChecklist(repository, github, store, watching),
    runWebOnly: () => appChecklist({ ...repository, phone: false }, github, store, watching),
  };
}

const byItem = (items: Awaited<ReturnType<typeof appChecklist>>, part: string) => {
  const found = items.find((entry) => entry.item.toLowerCase().includes(part));
  if (!found) throw new Error(`no item with ${part}`);
  return found;
};

test("there are eleven items in order", async () => {
  const items = await world().run();
  expect(items).toHaveLength(11);
  expect(items.map((entry) => entry.item)).toEqual([
    "Shared secrets are set",
    "Expo project ID is filled in",
    "Staging is set up",
    "Staging works",
    "App Store Connect key is set",
    "Production is set up",
    "Production release",
    "Production is being watched",
    "The Cloudflare token can read errors and usage",
    "The Expo token can read usage",
    "App Review contact given",
  ]);
});

test("a web-only app has the seven items that need no phone app, and needs only the Cloudflare secret", async () => {
  const w = world({ secrets: ["CLOUDFLARE_API_TOKEN"], watching: { expo: null } });
  const items = await w.runWebOnly();
  expect(items.map((entry) => entry.item)).toEqual([
    "Shared secrets are set",
    "Staging is set up",
    "Staging works",
    "Production is set up",
    "Production release",
    "Production is being watched",
    "The Cloudflare token can read errors and usage",
  ]);
  expect(byItem(items, "shared secrets").state).toBe("done");
  // The phone's config file and the Apple key are never read for it.
  expect(w.calls).not.toContain("file");
});

test("item 11: the App Review contact is the owner's until it is stored with all four fields", async () => {
  const contact = (value: string | undefined) => world({ watching: { reviewContact: () => value } }).run();
  const full = { firstName: "A", lastName: "B", phone: "1", email: "a@b.c" };

  expect(byItem(await contact(JSON.stringify(full)), "review contact")).toMatchObject({ state: "done" });

  for (const value of [
    undefined,
    "not json",
    JSON.stringify({ ...full, phone: "" }),
    JSON.stringify({ firstName: "A" }),
  ]) {
    const item = byItem(await contact(value), "review contact");
    expect(item.state).toBe("owner");
    expect(item.detail).toContain("Settings → App Review contact (/settings#review-contact)");
    expect(item.detail).toContain("first name, last name, phone and email");
    expect(item.detail).not.toContain("JSON");
    expect(item.detail).toContain(
      "The email in it is also shown on the app's support page, so use an address you're happy to publish.",
    );
    expect(JSON.stringify(item)).not.toContain("a@b.c");
  }
});

test("item 11: a complete contact that the repository does not have is the owner's, and says how it gets copied", async () => {
  const without = allSecrets.filter((secret) => secret !== "APP_REVIEW_CONTACT");
  const item = byItem(await world({ secrets: without }).run(), "review contact");

  expect(item.state).toBe("owner");
  expect(item.detail).toContain("APP_REVIEW_CONTACT");
  expect(item.detail).toContain("Settings → App Review contact (/settings#review-contact)");
  expect(item.detail).toContain("copied to the app");
  expect(JSON.stringify(item)).not.toContain("a@b.c");
  expect(byItem(await world({ secrets: allSecrets }).run(), "review contact")).toMatchObject({ state: "done" });
});

test("item 11: names that cannot be read fail the item with the error's words", async () => {
  const unreadable = world({ secrets: new ActionsSecretError("GitHub refused the token.") });
  expect(byItem(await unreadable.run(), "review contact")).toMatchObject({
    state: "failed",
    detail: "GitHub refused the token.",
  });
});

test("item 1: a missing required secret is the owner's, with where to add it", async () => {
  const items = await world({ secrets: ["EXPO_TOKEN", ...asc] }).run();
  expect(items[0]).toMatchObject({ state: "owner" });
  expect(items[0]?.detail).toContain("CLOUDFLARE_API_TOKEN");
  expect(items[0]?.detail).toContain("Settings → Shared by every app");
  expect(items[0]?.detail).not.toContain("EXPO_TOKEN");
  expect((await world({ secrets: required }).run())[0]).toMatchObject({ state: "done" });
});

test("item 5: the App Store Connect key is its own item and needs all three names", async () => {
  expect((await world({ secrets: required }).run())[4]).toMatchObject({ state: "owner" });
  const partial = (await world({ secrets: [...required, "APP_STORE_CONNECT_KEY"] }).run())[4];
  expect(partial?.detail).toContain("APP_STORE_CONNECT_KEY_ID");
  expect(partial?.detail).toContain("APP_STORE_CONNECT_ISSUER");
  expect((await world({ secrets: [...required, ...asc] }).run())[4]).toMatchObject({ state: "done" });
});

test("item 2: the placeholder in the app config means the owner has to fill the Expo project ID", async () => {
  const w = world({ config: "projectId: 'EAS_PROJECT_ID_PLACEHOLDER'" });
  const items = await w.run();
  expect(items[1]).toMatchObject({ state: "owner" });
  expect(items[1]?.detail).toContain("apps/mobile/app.config.ts");
  expect((await world().run())[1]).toMatchObject({ state: "done" });
});

test("item 3: the newest staging setup run decides", async () => {
  expect((await world().run())[2]).toMatchObject({ state: "done" });
  expect((await world({ run: { status: "in_progress", conclusion: null } }).run())[2]).toMatchObject({
    state: "factory",
  });
  expect((await world({ run: null }).run())[2]).toMatchObject({ state: "factory" });
  const failed = (await world({ run: { status: "completed", conclusion: "failure" } }).run())[2];
  expect(failed).toMatchObject({ state: "failed" });
  expect(failed?.detail).toContain("failure");
});

test("item 4: the newest staging marker, looking back past commits that have none", async () => {
  const comments = { [sha("b")]: [bot(1, staging(true))] };
  expect((await world({ commits: [sha("a"), sha("b")], comments }).run())[3]).toMatchObject({ state: "done" });
  const bad = { [sha("a")]: [bot(1, staging(false, "The build broke."))] };
  const failed = (await world({ commits: [sha("a"), sha("b")], comments: bad }).run())[3];
  expect(failed).toMatchObject({ state: "failed", detail: expect.stringContaining("The build broke.") });
  expect((await world().run())[3]).toMatchObject({ state: "factory" });
  // A person's comment that looks like a marker is not believed.
  const faked = { [sha("a")]: [{ id: 1, author: "mallory", bot: false, body: staging(true) }] };
  expect((await world({ comments: faked }).run())[3]).toMatchObject({ state: "factory" });
});

test("item 6: setup's marker is read on the setup commit, skipping comments at or below setup_after", async () => {
  expect((await world().run())[5]).toMatchObject({ state: "owner" });
  const started = { setupState: "starting" as const, setupSha: sha("c"), setupAfter: 5 };
  const old = { [sha("c")]: [bot(5, production("setup", true))] };
  expect((await world({ setup: started, comments: old }).run())[5]).toMatchObject({ state: "factory" });
  const fresh = { [sha("c")]: [bot(5, production("setup", false)), bot(6, production("setup", true))] };
  expect((await world({ setup: started, comments: fresh }).run())[5]).toMatchObject({ state: "done" });
  const bad = { [sha("c")]: [bot(6, production("setup", false, "No Cloudflare account."))] };
  const failed = (await world({ setup: started, comments: bad }).run())[5];
  expect(failed).toMatchObject({ state: "failed", detail: expect.stringContaining("No Cloudflare account.") });
  // A release marker on that commit is not setup's.
  const other = { [sha("c")]: [bot(6, production("release", true, undefined, "1.0.0"))] };
  expect((await world({ setup: started, comments: other }).run())[5]).toMatchObject({ state: "factory" });
});

test("item 6: a setup that failed with no result is failed, and one that is starting is waiting", async () => {
  const none = { [sha("c")]: [] };
  const failed = { setupState: "failed" as const, setupSha: sha("c"), setupAfter: 0 };
  const item = (await world({ setup: failed, comments: none }).run())[5];
  expect(item).toMatchObject({ state: "failed" });
  expect(item?.detail).toContain("Tap Set up production");
  const starting = { setupState: "starting" as const, setupSha: sha("c"), setupAfter: 0 };
  expect((await world({ setup: starting, comments: none }).run())[5]).toMatchObject({ state: "factory" });
});

test("item 7: the newest release row, with its version", async () => {
  const state = async (latest: ProductionRelease | null) => (await world({ latest }).run())[6];
  expect(await state(null)).toMatchObject({ state: "factory" });
  const proposed = await state(release({ state: "proposed" }));
  expect(proposed).toMatchObject({ state: "owner" });
  expect(proposed?.detail).toContain("1.2.0");
  expect(await state(release({ state: "releasing" }))).toMatchObject({ state: "factory" });
  const live = await state(release({ state: "released" }));
  expect(live).toMatchObject({ state: "done" });
  expect(live?.detail).toContain("1.2.0");
  const back = await state(release({ state: "rolled_back", reason: "The live check failed." }));
  expect(back).toMatchObject({ state: "failed", detail: expect.stringContaining("1.2.0") });
  expect(back?.detail).toContain("The live check failed.");
  expect(await state(release({ state: "failed" }))).toMatchObject({ state: "failed" });
  expect(await state(release({ state: "declined" }))).toMatchObject({ state: "factory" });
});

test("an item that cannot be read is failed in plain words and the rest still show", async () => {
  const items = await world({
    secrets: new TypeError("fetch failed: Bearer ghp_secret"),
    commits: new ReleasePublishError("GitHub could not be reached. Try again."),
  }).run();
  expect(items).toHaveLength(11);
  expect(items[0]).toMatchObject({ state: "failed", detail: "GitHub could not be reached." });
  expect(items[4]).toMatchObject({ state: "failed" });
  expect(items[1]).toMatchObject({ state: "failed" });
  expect(items[3]).toMatchObject({ state: "failed", detail: "GitHub could not be reached. Try again." });
  expect(items[2]).toMatchObject({ state: "done" });
  expect(JSON.stringify(items)).not.toContain("ghp_");
});

test("secrets are read as names once, and nothing asks for a value", async () => {
  const w = world();
  await w.run();
  expect(w.calls.filter((call) => call === "secrets")).toHaveLength(1);
  expect(Object.keys(w.github).sort()).toEqual(["comments", "file", "latestRun", "recentCommits", "secretNames"]);
  expect(byItem(await w.run(), "shared").detail ?? "").not.toMatch(/ghp_|sk-/);
});

const watched = { apiUrl: "https://api.shop.example" };

test("item 8: watched needs a known API address and a passing last check", async () => {
  expect((await world().run())[7]).toMatchObject({ state: "factory" });
  expect((await world({ setup: watched, watching: { uptime: () => null } }).run())[7]).toMatchObject({
    state: "factory",
  });
  expect((await world({ setup: watched }).run())[7]).toMatchObject({ state: "done" });
  const down = () => ({ failures: 2, downSince: 5, announcedDown: true, checkedAt: 9 });
  expect((await world({ setup: watched, watching: { uptime: down } }).run())[7]).toMatchObject({ state: "failed" });
  // One failure is not yet down, but the last check did not pass.
  const once = () => ({ failures: 1, downSince: 5, announcedDown: false, checkedAt: 9 });
  expect((await world({ setup: watched, watching: { uptime: once } }).run())[7]).toMatchObject({ state: "failed" });
});

test("item 9: the Cloudflare token calls account(); a missing token is the owner's with the Settings hint", async () => {
  let calls = 0;
  const ok = world({
    watching: {
      cloudflare: async () => {
        calls += 1;
        return "acct";
      },
    },
  });
  expect((await ok.run())[8]).toMatchObject({ state: "done" });
  expect(calls).toBe(1);
  const missing = (await world({ watching: { cloudflare: null } }).run())[8];
  expect(missing).toMatchObject({ state: "owner" });
  expect(missing?.detail).toContain("Settings");
  expect(missing?.detail).toContain("Account Analytics: Read");
  const refused = (
    await world({
      watching: {
        cloudflare: async () => {
          throw new CloudflareReadError("Cloudflare refused the read token's request (status 403).");
        },
      },
    }).run()
  )[8];
  expect(refused).toMatchObject({ state: "failed", detail: expect.stringContaining("403") });
});

test("item 10: the Expo token passes when usage gives at least one number", async () => {
  expect((await world().run())[9]).toMatchObject({ state: "done" });
  expect((await world({ watching: { expo: async () => ({}) } }).run())[9]).toMatchObject({ state: "failed" });
  const missing = (await world({ watching: { expo: null } }).run())[9];
  expect(missing).toMatchObject({ state: "owner" });
  expect(missing?.detail).toContain("Settings");
  expect(missing?.detail).toContain("Expo token");
  const refused = (
    await world({
      watching: {
        expo: async () => {
          throw new ExpoReadError("Expo could not be reached.");
        },
      },
    }).run()
  )[9];
  expect(refused).toMatchObject({ state: "failed", detail: "Expo could not be reached." });
});

test("an address the uptime check refuses is failed, with the reason", async () => {
  for (const apiUrl of ["https://localhost", "https://10.0.0.1", "https://intranet"]) {
    const item = (await world({ setup: { apiUrl } }).run())[7];
    expect(item).toMatchObject({ state: "failed", detail: expect.stringContaining("not one the factory checks") });
  }
});

test("a token value is never requested or shown", async () => {
  const secret = "cf-secret-value-1234";
  const w = world({
    setup: watched,
    watching: {
      cloudflare: async (...args: unknown[]) => {
        expect(args).toHaveLength(0);
        throw new CloudflareReadError(`Cloudflare refused the read token's request (status 403).`);
      },
      expo: async (...args: unknown[]) => {
        expect(args).toHaveLength(0);
        throw new ExpoReadError(`Expo refused the read token's request (status 401).`);
      },
    },
  });
  const text = JSON.stringify(await w.run());
  expect(text).toContain("status 403");
  expect(text).toContain("status 401");
  expect(text).not.toContain(secret);
  expect(text).not.toMatch(/Bearer/);
});
