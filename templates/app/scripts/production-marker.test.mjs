import assert from "node:assert/strict";
import { test } from "node:test";
import { parseProductionMarker, productionMarker } from "./production-marker.mjs";

test("round trips for each step", () => {
  const cases = [
    { step: "setup", ok: true },
    { step: "release", ok: true, version: "1.2.3", kind: "update", rolledBack: false, fingerprint: "abc" },
    { step: "release", ok: false, version: "1.2.4", kind: "build", rolledBack: true, reason: "health failed" },
    { step: "release", ok: false, version: "1.2.5", kind: "none", deployed: true, reason: "phone failed" },
    { step: "store", ok: true, version: "1.0.0", state: "submitted", appId: "1234567890" },
    { step: "store", ok: true, state: "waiting_for_build" },
    { step: "store", ok: false, reason: "Apple refused the build." },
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

const DB = "0b6b9c1e-3f4a-4d2b-8c7e-123456789abc";
test("the addresses and database id round trip", () => {
  const result = {
    step: "setup",
    ok: true,
    apiUrl: "https://shop-api-production.me.workers.dev",
    webUrl: "https://shop-web-production.me.workers.dev",
    databaseId: DB,
  };
  assert.deepEqual(parseProductionMarker(productionMarker(result)), result);
});
test("an invalid address is dropped and the marker still stands", () => {
  for (const bad of [
    "http://a.workers.dev",
    "https://a.workers.dev/x",
    "https://a.workers.dev:8443",
    "https://a.workers.dev/",
    "https://A.workers.dev",
    "https://",
    `https://${"a".repeat(201)}`,
    42,
    null,
  ]) {
    const line = productionMarker({ step: "release", ok: false, reason: "r", apiUrl: bad, webUrl: bad });
    assert.deepEqual(parseProductionMarker(line), { step: "release", ok: false, reason: "r" }, String(bad));
    const raw = `<!-- factory-production ${JSON.stringify({ step: "release", ok: true, apiUrl: bad })} -->`;
    assert.deepEqual(parseProductionMarker(raw), { step: "release", ok: true }, String(bad));
  }
});
test("an invalid database id is dropped", () => {
  for (const bad of ["abc", `${DB}0`, DB.toUpperCase(), 7, ""]) {
    const raw = `<!-- factory-production ${JSON.stringify({ step: "setup", ok: true, databaseId: bad })} -->`;
    assert.deepEqual(parseProductionMarker(raw), { step: "setup", ok: true }, String(bad));
  }
});

test("valid edge values are kept", () => {
  const host = "a-b.".repeat(50);
  assert.equal(host.length, 200);
  const result = {
    step: "setup",
    ok: true,
    apiUrl: `https://${host}`,
    webUrl: "https://a-b.c-d.workers.dev",
    databaseId: "0".repeat(36),
  };
  assert.deepEqual(parseProductionMarker(productionMarker(result)), result);
  assert.equal(
    parseProductionMarker(productionMarker({ step: "setup", ok: true, databaseId: "-".repeat(36) })).databaseId,
    "-".repeat(36),
  );
});

test("a store marker takes only a known state and a digits-only app id", () => {
  for (const state of ["waiting_for_build", "submitted", "in_review", "approved", "rejected", "cancelled"]) {
    assert.equal(parseProductionMarker(productionMarker({ step: "store", ok: true, state })).state, state);
  }
  for (const state of ["live", "", 3, null]) {
    assert.throws(() => productionMarker({ step: "store", ok: true, state }), /state/, String(state));
  }
  for (const appId of ["12a", "", "-1", 12, "1".repeat(21)]) {
    assert.throws(() => productionMarker({ step: "store", ok: true, appId }), /appId/, String(appId));
  }
  const raw = `<!-- factory-production ${JSON.stringify({ step: "store", ok: true, state: "nope" })} -->`;
  assert.equal(parseProductionMarker(raw), null);
});
