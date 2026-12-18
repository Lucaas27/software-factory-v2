import assert from "node:assert/strict";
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
