import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { SharedSecretList } from "../src/components/settings/tokens-card";
import { openDatabase } from "../src/storage/database.ts";
import { currentVersion } from "../src/storage/migrations/index.ts";
import {
  missingSharedSecrets,
  requiredSharedSecrets,
  sharedSecretLabel,
  sharedSecretNames,
  TokenStore,
} from "../src/storage/tokens.ts";

const key = randomBytes(32);

function withStore(run: (tokens: TokenStore) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "factory-shared-"));
  const tokens = new TokenStore(join(dir, "factory.sqlite"), { secretKey: key });

  try {
    run(tokens);
  } finally {
    tokens.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("each shared secret stores, reads back and shows only its last four characters", () =>
  withStore((tokens) => {
    expect(sharedSecretNames).toHaveLength(7);

    for (const name of sharedSecretNames) {
      // The review contact is JSON and shows no part of its value, not even a hint.
      const value = name === "app_review_contact" ? '{"firstName":"Ada","phone":"wxyz"}' : "secretvalue-wxyz";
      const hint = name === "app_review_contact" ? "" : "wxyz";

      expect(tokens.set(name, value)).toMatchObject({ name, source: "settings", hint });
      expect(tokens.read(name)).toBe(value);
    }

    expect(JSON.stringify(tokens.list())).not.toContain("secretvalue");
  }));

test("the App Store Connect key takes 3,000 characters and other tokens refuse 2,000", () =>
  withStore((tokens) => {
    const long = "A".repeat(3_000);

    expect(tokens.set("app_store_connect_key", long).hint).toBe("AAAA");
    expect(tokens.read("app_store_connect_key")).toBe(long);
    expect(() => tokens.set("app_store_connect_key", "A".repeat(4_097))).toThrow();
    expect(() => tokens.set("cloudflare", "A".repeat(2_000))).toThrow();
    expect(() => tokens.set("expo", "has a space")).toThrow();
  }));

test("missingSharedSecrets lists the required ones that are unset", () =>
  withStore((tokens) => {
    expect(requiredSharedSecrets).toEqual(["cloudflare", "expo"]);
    expect(missingSharedSecrets(tokens)).toEqual(["cloudflare", "expo"]);
    tokens.set("cloudflare", "cloudflare-token-1");
    expect(missingSharedSecrets(tokens)).toEqual(["expo"]);
    expect(missingSharedSecrets(tokens, ["resend", "expo"])).toEqual(["resend", "expo"]);
    tokens.set("expo", "expo-token-1234");
    expect(missingSharedSecrets(tokens)).toEqual([]);
  }));

test("labels are plain words", () => {
  expect(sharedSecretNames.map(sharedSecretLabel)).toEqual([
    "Cloudflare token",
    "Expo token",
    "Resend key",
    "App Store Connect key",
    "App Store Connect key ID",
    "App Store Connect issuer ID",
    "App Review contact",
  ]);
});

test("migration 066 keeps stored tokens, allows the new names, and is a no-op the second time", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-migrate-"));
  const path = join(dir, "factory.sqlite");

  try {
    // Make a database as migration 060 leaves it: version 65 with the old name list.
    const old = openDatabase(path);
    old.exec(`
      DROP TABLE stored_tokens;
      CREATE TABLE stored_tokens (
        name TEXT PRIMARY KEY CHECK (name IN (
          'claude_oauth', 'codex_api_key', 'copilot_token', 'github_account', 'github_read', 'github_publish',
          'bitbucket_publish', 'slack_bot', 'slack_app'
        )),
        sealed TEXT NOT NULL,
        hint TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      PRAGMA user_version = 65;
    `);
    const insert = old.prepare("INSERT INTO stored_tokens (name, sealed, hint, updated_at) VALUES (?, ?, ?, ?)");
    insert.run("slack_bot", "sealed-one", "aaaa", 111);
    insert.run("claude_oauth", "sealed-two", "bbbb", 222);
    insert.run("bitbucket_publish", "sealed-three", "cccc", 333);
    expect(() => insert.run("expo", "x", "xxxx", 1)).toThrow();
    old.close();

    const rows = (db: ReturnType<typeof openDatabase>) =>
      db.prepare("SELECT name, sealed, hint, updated_at FROM stored_tokens ORDER BY name").all();
    const expected = [
      { name: "bitbucket_publish", sealed: "sealed-three", hint: "cccc", updated_at: 333 },
      { name: "claude_oauth", sealed: "sealed-two", hint: "bbbb", updated_at: 222 },
      { name: "slack_bot", sealed: "sealed-one", hint: "aaaa", updated_at: 111 },
    ];

    const first = openDatabase(path);
    expect(rows(first).map((row) => ({ ...row }))).toEqual(expected);
    first
      .prepare("INSERT INTO stored_tokens (name, sealed, hint, updated_at) VALUES (?, ?, ?, ?)")
      .run("app_store_connect_issuer", "s", "dddd", 4);
    first.prepare("DELETE FROM stored_tokens WHERE name = 'app_store_connect_issuer'").run();
    first.exec("PRAGMA user_version = 65");
    first.close();

    // Run again from version 65: the table already names the new names, so nothing is rebuilt.
    const second = openDatabase(path);
    expect(rows(second).map((row) => ({ ...row }))).toEqual(expected);
    expect(
      (second.prepare("SELECT sql FROM sqlite_master WHERE name = 'stored_tokens'").get() as { sql: string }).sql,
    ).toContain("app_store_connect_issuer");
    expect(second.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: currentVersion });
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Settings shows the group without the review contact, marks the required two and never a value", () => {
  const status = (name: string, set: boolean) => ({
    name: name as never,
    source: set ? ("settings" as const) : null,
    hint: set ? "wxyz" : null,
    updatedAt: set ? 1 : null,
  });
  const output = renderToStaticMarkup(
    <SharedSecretList tokens={sharedSecretNames.map((name) => status(name, name === "expo"))} onChanged={() => {}} />,
  );

  expect(output).toContain("Shared by every app");
  for (const name of sharedSecretNames) {
    // The review contact has a card of its own.
    if (name === "app_review_contact") expect(output).not.toContain(sharedSecretLabel(name));
    else expect(output).toContain(sharedSecretLabel(name));
  }
  expect(output.match(/Required/g)).toHaveLength(2);
  expect(output).toContain("Saved, ends in wxyz");
  expect(output).toContain("paste all of it, including the BEGIN and END lines");
  expect(output).not.toContain("base64 -i");
  expect(output).toContain("Users and Access");
  expect(output).toContain("Apple Developer Program");
});
