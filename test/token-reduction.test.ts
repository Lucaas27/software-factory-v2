import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { watchingChecklist } from "../src/server/production-actions.ts";
import { openDatabase } from "../src/storage/database.ts";
import { migration } from "../src/storage/migrations/077-drop-read-tokens.ts";
import { TokenStore, tokenName } from "../src/storage/tokens.ts";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-token-reduction-"));
  path = join(dir, "factory.sqlite");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("there are no separate read tokens any more", () => {
  expect(tokenName.safeParse("cloudflare_read").success).toBe(false);
  expect(tokenName.safeParse("expo_read").success).toBe(false);
});

test("migration 077 drops the two read tokens, keeps the rest, and can run twice", () => {
  // A database that still has them, as version 76 leaves it.
  const db = openDatabase(path);

  try {
    db.exec(`INSERT INTO stored_tokens (name, sealed, hint, updated_at) VALUES
      ('cloudflare_read', 'sealed-a', 'aaaa', 1), ('expo_read', 'sealed-b', 'bbbb', 2),
      ('cloudflare', 'sealed-c', 'cccc', 3), ('slack_bot', 'sealed-d', 'dddd', 4)`);
    migration.up(db);
    migration.up(db);

    expect(db.prepare("SELECT name FROM stored_tokens ORDER BY name").all()).toEqual([
      { name: "cloudflare" },
      { name: "slack_bot" },
    ]);
  } finally {
    db.close();
  }

  // The store reads what is left without tripping over a removed name.
  const tokens = new TokenStore(path, { secretKey: Buffer.alloc(32, 7) });

  try {
    expect(tokens.list().map((token) => token.name)).not.toContain("cloudflare_read");
  } finally {
    tokens.close();
  }
});

test("the production checks read with the shared Cloudflare and Expo tokens", async () => {
  const tokens = new TokenStore(path, { secretKey: Buffer.alloc(32, 7) });
  const watch = { uptime: () => null };

  try {
    expect(watchingChecklist(tokens, watch)).toMatchObject({ cloudflare: null, expo: null });

    tokens.set("cloudflare", "cf-shared-token-1");
    tokens.set("expo", "expo-shared-token-1");

    const seen: string[] = [];
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(String((init?.headers as Record<string, string>)?.authorization ?? ""));
      return Response.json({ success: true, result: [{ id: "a".repeat(32) }] });
    }) as typeof fetch;
    const checklist = watchingChecklist(tokens, watch, fetcher);

    expect(checklist.cloudflare).toBeTypeOf("function");
    expect(checklist.expo).toBeTypeOf("function");
    await checklist.cloudflare?.();
    expect(seen.join(" ")).toContain("cf-shared-token-1");
  } finally {
    tokens.close();
  }
});
