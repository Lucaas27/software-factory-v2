import assert from "node:assert/strict";
import { test } from "node:test";
import { parseProductionMarker, productionMarker } from "./production-marker.mjs";

test("round trips for each step", () => {
  const cases = [
    { step: "setup", ok: true },
    { step: "release", ok: true, version: "1.2.3", kind: "update", rolledBack: false, fingerprint: "abc" },
    { step: "release", ok: false, version: "1.2.4", kind: "build", rolledBack: true, reason: "health failed" },
    { step: "release", ok: false, version: "1.2.5", kind: "none", deployed: true, reason: "phone failed" },
    { step: "restore", ok: true, bookmark: "0000-abc-123", bookmarkAt: "2026-12-18T10:00:00.000Z" },
  ];
  for (const result of cases) assert.deepEqual(parseProductionMarker(productionMarker(result)), result);
});
test("is one line in comment form", () => {
  const line = productionMarker({ step: "setup", ok: false });
  assert.match(line, /^<!-- factory-production \{.*\} -->$/);
  assert.equal(line.includes("\n"), false);
});
test("drops unknown fields", () => {
  const line = productionMarker({ step: "setup", ok: true, secret: "x" });
  assert.deepEqual(parseProductionMarker(line), { step: "setup", ok: true });
});
test("rejects an unknown step, kind or bad types", () => {
  assert.throws(() => productionMarker({ step: "deploy", ok: true }));
  assert.throws(() => productionMarker({ step: "setup", ok: "yes" }));
  assert.throws(() => productionMarker({ step: "release", ok: true, kind: "x" }));
  assert.throws(() => productionMarker({ step: "release", ok: true, rolledBack: "no" }));
  assert.throws(() => productionMarker({ step: "release", ok: true, deployed: "yes" }));
  assert.throws(() => productionMarker({ step: "release", ok: true, version: "v1" }));
  assert.throws(() => productionMarker({ step: "restore", ok: true, bookmark: "bad bookmark!" }));
  assert.throws(() => productionMarker({ step: "restore", ok: true, bookmarkAt: "yesterday" }));
  assert.throws(() => productionMarker(null));
  assert.equal(parseProductionMarker('<!-- factory-production {"step":"x","ok":true} -->'), null);
  assert.equal(parseProductionMarker('<!-- factory-production {"step":"setup","ok":1} -->'), null);
  assert.equal(parseProductionMarker("<!-- factory-production {nope} -->"), null);
  assert.equal(parseProductionMarker("nothing here"), null);
});
test("cuts reason to 300 characters", () => {
  const parsed = parseProductionMarker(productionMarker({ step: "release", ok: false, reason: "a".repeat(500) }));
  assert.equal(parsed.reason.length, 300);
  const raw = `<!-- factory-production ${JSON.stringify({ step: "setup", ok: false, reason: "b".repeat(400) })} -->`;
  assert.equal(parseProductionMarker(raw).reason.length, 300);
});
test("fingerprint is at most 128 characters", () => {
  const mk = (fingerprint) =>
    `<!-- factory-production ${JSON.stringify({ step: "release", ok: true, fingerprint })} -->`;
  assert.equal(parseProductionMarker(mk("f".repeat(128))).fingerprint.length, 128);
  assert.equal(parseProductionMarker(mk("f".repeat(129))), null);
});
test("a reason with --> cannot end the comment early", () => {
  const line = productionMarker({ step: "release", ok: false, reason: "bad --> <!-- x\nnext" });
  assert.equal(line.includes("\n"), false);
  assert.equal(line.indexOf("-->"), line.length - 3);
  assert.equal(parseProductionMarker(line).step, "release");
});
test("raw U+2028 and U+2029 in a reason round trip", () => {
  for (const ch of ["\u2028", "\u2029"]) {
    const line = productionMarker({ step: "setup", ok: false, reason: `a${ch}b` });
    assert.equal(line.includes(ch), false);
    assert.equal(parseProductionMarker(line).reason, `a${ch}b`);
  }
  const raw = `<!-- factory-production {"step":"setup","ok":true,"reason":"a\u2028b"} -->`;
  assert.equal(parseProductionMarker(raw).reason, "a\u2028b");
});
test("the last marker in the text wins", () => {
  const text = `${productionMarker({ step: "setup", ok: true })}\n> quoted\n${productionMarker({ step: "release", ok: false })}`;
  assert.equal(parseProductionMarker(text).step, "release");
});
test("is not confused with a staging marker", () => {
  assert.equal(parseProductionMarker('<!-- factory-release {"kind":"none","ok":true} -->'), null);
});

test("the command prints usage, not a stack, on invalid JSON", async () => {
  const { spawnSync } = await import("node:child_process");
  const script = new URL("./production-marker.mjs", import.meta.url).pathname;
  const result = spawnSync(process.execPath, [script, "{nope"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage: production-marker\.mjs/);
  assert.equal(result.stderr.includes("    at "), false);
});
