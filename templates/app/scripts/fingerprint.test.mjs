import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { nativeFingerprint } from "./fingerprint.mjs";

const mobile = fileURLToPath(new URL("../apps/mobile", import.meta.url));

test("fingerprint of apps/mobile is stable", { timeout: 120000 }, async () => {
  const a = await nativeFingerprint(mobile);
  const b = await nativeFingerprint(mobile);
  assert.ok(a.length > 0);
  assert.equal(a, b);
});

test("changing the iOS bundle identifier changes the hash", { timeout: 120000 }, async () => {
  const dir = mkdtempSync(join(fileURLToPath(new URL("..", import.meta.url)), ".fp-fixture-"));
  try {
    const write = (id) => {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "fx", version: "1.0.0", dependencies: { expo: "*" } }),
      );
      writeFileSync(
        join(dir, "app.json"),
        JSON.stringify({ expo: { name: "fx", slug: "fx", ios: { bundleIdentifier: id } } }),
      );
    };
    write("com.example.one");
    const one = await nativeFingerprint(dir);
    write("com.example.two");
    assert.notEqual(await nativeFingerprint(dir), one);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
