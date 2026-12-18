import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { copySharedSecretsToApps } from "../src/server/product-approval.ts";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { openDatabase } from "../src/storage/database.ts";
import { ProductionWatchStore } from "../src/storage/production-watch.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import {
  actionsSecretNames,
  isSharedSecret,
  sharedSecretNames,
  TokenStore,
  tokenValueFor,
} from "../src/storage/tokens.ts";

let dir = "";
let path = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-watch-store-"));
  path = join(dir, "factory.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const minute = 60_000;
const t0 = Date.parse("2026-12-18T10:00:00.000Z");

/** A fresh store each call, as after a restart. */
function reopen() {
  const store = new ProductionWatchStore(path);
  return { store, done: () => store.close() };
}
function use<T>(run: (store: ProductionWatchStore) => T): T {
  const { store, done } = reopen();
  try {
    return run(store);
  } finally {
    done();
  }
}

test("a failed check says down on the second failure, and again until the post is recorded as sent", () => {
  expect(use((s) => s.uptime("r1", "api"))).toBeNull();
  expect(use((s) => s.recordCheck("r1", "api", false, t0))).toEqual({ wentDown: false, cameUp: false });
  expect(use((s) => s.recordCheck("r1", "api", false, t0 + minute))).toEqual({ wentDown: true, cameUp: false });
  // The post failed, so nothing was recorded: the next minute says it again.
  expect(use((s) => s.recordCheck("r1", "api", false, t0 + 2 * minute))).toEqual({ wentDown: true, cameUp: false });
  expect(use((s) => s.uptime("r1", "api"))).toMatchObject({ failures: 3, announcedDown: false });
  use((s) => s.announceDown("r1", "api", t0 + 2 * minute));
  expect(use((s) => s.recordCheck("r1", "api", false, t0 + 3 * minute))).toEqual({ wentDown: false, cameUp: false });
  expect(use((s) => s.uptime("r1", "api"))).toMatchObject({ failures: 4, announcedDown: true });
});

test("one success after an announced down says it is back until that post is recorded", () => {
  use((s) => s.recordCheck("r1", "api", false, t0));
  use((s) => s.recordCheck("r1", "api", false, t0 + minute));
  use((s) => s.announceDown("r1", "api", t0 + minute));
  expect(use((s) => s.recordCheck("r1", "api", true, t0 + 6 * minute))).toEqual({
    wentDown: false,
    cameUp: true,
    downFor: 6 * minute,
  });
  // The post failed: the state is kept, so the next minute says it again.
  expect(use((s) => s.recordCheck("r1", "api", true, t0 + 7 * minute))).toMatchObject({ cameUp: true });
  use((s) => s.announceUp("r1", "api"));
  expect(use((s) => s.recordCheck("r1", "api", true, t0 + 8 * minute))).toEqual({ wentDown: false, cameUp: false });
  expect(use((s) => s.uptime("r1", "api"))).toMatchObject({ failures: 0, downSince: null, announcedDown: false });
});

test("a recovery after a down that was never announced is silent and resets the state", () => {
  use((s) => s.recordCheck("r1", "api", false, t0));
  expect(use((s) => s.recordCheck("r1", "api", false, t0 + minute))).toMatchObject({ wentDown: true });
  expect(use((s) => s.recordCheck("r1", "api", true, t0 + 2 * minute))).toEqual({ wentDown: false, cameUp: false });
  expect(use((s) => s.uptime("r1", "api"))).toMatchObject({ failures: 0, downSince: null, announcedDown: false });
});

test("a single failure followed by a success says nothing, and the targets are separate", () => {
  use((s) => s.recordCheck("r1", "api", false, t0));
  expect(use((s) => s.recordCheck("r1", "api", true, t0 + minute))).toEqual({ wentDown: false, cameUp: false });
  expect(use((s) => s.recordCheck("r1", "web", false, t0))).toEqual({ wentDown: false, cameUp: false });
  expect(use((s) => s.recordCheck("r1", "api", false, t0 + 2 * minute))).toEqual({ wentDown: false, cameUp: false });
});

test("the cursor is kept per repository and stage", () => {
  expect(use((s) => s.cursor("r1", "production"))).toBeNull();
  use((s) => s.setCursor("r1", "production", 100));
  use((s) => s.setCursor("r1", "staging", 50));
  use((s) => s.setCursor("r1", "production", 200));
  expect(use((s) => s.cursor("r1", "production"))).toBe(200);
  expect(use((s) => s.cursor("r1", "staging"))).toBe(50);
  expect(use((s) => s.cursor("r2", "production"))).toBeNull();
});

test("recordKinds returns only kinds new for that repository and stage, and is idempotent", () => {
  const kinds = [
    { fingerprint: "a", sample: "boom", count: 3 },
    { fingerprint: "b", sample: "x".repeat(500), count: 1 },
  ];

  expect(use((s) => s.recordKinds("r1", "production", kinds, t0))).toEqual([
    { fingerprint: "a", sample: "boom", count: 3 },
    { fingerprint: "b", sample: "x".repeat(200), count: 1 },
  ]);
  expect(use((s) => s.recordKinds("r1", "production", kinds, t0 + minute))).toEqual([]);
  expect(use((s) => s.recordKinds("r1", "staging", [kinds[0]!], t0))).toHaveLength(1);
  expect(use((s) => s.recordKinds("r2", "production", [kinds[0]!], t0))).toHaveLength(1);
  // The same kind twice in one list is one new kind.
  expect(use((s) => s.recordKinds("r3", "production", [kinds[0]!, kinds[0]!], t0))).toHaveLength(1);
});

test("announced kinds are marked, and a staging kind first seen recently is found", () => {
  use((s) => s.recordKinds("r1", "staging", [{ fingerprint: "a", sample: "boom", count: 1 }], t0));
  expect(use((s) => s.newStagingKindSince("r1", t0 - minute))).toBe(true);
  expect(use((s) => s.newStagingKindSince("r1", t0 + minute))).toBe(false);
  expect(use((s) => s.newStagingKindSince("r2", t0 - minute))).toBe(false);

  // Production kinds do not count as staging ones.
  use((s) => s.recordKinds("r2", "production", [{ fingerprint: "a", sample: "boom", count: 1 }], t0));
  expect(use((s) => s.newStagingKindSince("r2", t0 - minute))).toBe(false);

  use((s) => s.markAnnounced("r1", "staging", ["a"]));
  use((s) => s.markAnnounced("r1", "staging", []));
  expect(use((s) => s.unannounced("r1", "staging"))).toEqual([]);
});

test("a usage warning is remembered per metric, period and level across restarts", () => {
  expect(use((s) => s.warned("workers", "2026-12-18", 70))).toBe(false);
  use((s) => s.recordWarning("workers", "2026-12-18", 70, t0));
  use((s) => s.recordWarning("workers", "2026-12-18", 70, t0 + minute));
  expect(use((s) => s.warned("workers", "2026-12-18", 70))).toBe(true);
  expect(use((s) => s.warned("workers", "2026-12-18", 90))).toBe(false);
  expect(use((s) => s.warned("workers", "2026-12-19", 70))).toBe(false);
  expect(use((s) => s.warned("d1", "2026-12-18", 70))).toBe(false);
});

test("migration 069 can run twice and keeps what is stored", () => {
  const tokens = new TokenStore(path, { secretKey: Buffer.alloc(32, 7) });
  tokens.set("cloudflare_read", "read-token-value-1");
  tokens.close();
  const db = openDatabase(path);

  try {
    db.exec("PRAGMA user_version = 68");
    // Reopening runs 069 again over a database that already has it.
  } finally {
    db.close();
  }

  const again = new TokenStore(path, { secretKey: Buffer.alloc(32, 7) });
  expect(again.read("cloudflare_read")).toBe("read-token-value-1");
  again.set("expo_read", "expo-read-value-1");
  again.close();
  use((s) => s.recordWarning("m", "p", 1, t0));
  expect(use((s) => s.warned("m", "p", 1))).toBe(true);
});

test("addresses fill only the fields given and keep the last good value", () => {
  const repositories = new RepositoryStore(path);
  const app = repositories.ensure({ provider: "github", owner: "acme", name: "streaks", defaultBranch: "main" });
  const production = new AppProductionStore(path);

  try {
    expect(production.production(app.id)).toMatchObject({ apiUrl: null, webUrl: null, databaseId: null });
    production.setAddresses(
      app.id,
      { apiUrl: "https://api.example.com", databaseId: "a".repeat(36) },
      "2026-12-18T10:00:00.000Z",
    );
    production.setAddresses(app.id, { webUrl: "https://web.example.com" }, "2026-12-18T11:00:00.000Z");
    production.setAddresses(app.id, {}, "2026-12-18T12:00:00.000Z");
    expect(production.production(app.id)).toMatchObject({
      setupState: "none",
      apiUrl: "https://api.example.com",
      webUrl: "https://web.example.com",
      databaseId: "a".repeat(36),
    });
    // Setting up afterwards still works on a row that only holds addresses.
    expect(production.markSetupStarting(app.id, "b".repeat(40), "2026-12-18T13:00:00.000Z")).toBe(true);
    expect(production.production(app.id).apiUrl).toBe("https://api.example.com");
  } finally {
    production.close();
    repositories.close();
  }
});

test("the read tokens are factory-only: not shared, not copied, not in the checklist's secret list", async () => {
  expect(isSharedSecret("cloudflare_read")).toBe(false);
  expect(isSharedSecret("expo_read")).toBe(false);
  expect(sharedSecretNames).not.toContain("cloudflare_read");
  expect(sharedSecretNames).not.toContain("expo_read");
  expect(Object.keys(actionsSecretNames)).not.toContain("cloudflare_read");
  expect(Object.keys(actionsSecretNames)).not.toContain("expo_read");
  expect(tokenValueFor("cloudflare_read")).toBe(tokenValueFor("cloudflare"));

  const puts: Record<string, string>[] = [];
  const values: Record<string, string> = {
    cloudflare: "cf-1",
    expo: "expo-1",
    cloudflare_read: "cf-read-1",
    expo_read: "expo-read-1",
  };
  await copySharedSecretsToApps({
    app: {
      shared: { missing: () => [], read: (name) => values[name] },
      putSecrets: async (input) => void puts.push(input.secrets),
    },
    apps: {
      appRepositories: () => [
        {
          id: "1",
          owner: "acme",
          name: "a",
          defaultBranch: "main",
          releasedSha: null,
          lastOkSha: null,
          lastOkAt: null,
          lastFailedAt: null,
        },
      ],
    },
  });

  expect(puts).toEqual([{ CLOUDFLARE_API_TOKEN: "cf-1", EXPO_TOKEN: "expo-1" }]);
  expect(JSON.stringify(puts)).not.toContain("read-1");
});
