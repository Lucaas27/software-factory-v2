import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReleaseMarker, releaseMarker } from "./release-marker.mjs";

test("round trips through parse", () => {
  const result = { kind: "update", ok: true, preview: "https://x.dev/p", reason: "fine", fingerprint: "abc" };
  assert.deepEqual(parseReleaseMarker(releaseMarker(result)), result);
});
test("is one line in comment form", () => {
  const line = releaseMarker({ kind: "none", ok: false });
  assert.match(line, /^<!-- factory-release \{.*\} -->$/);
  assert.equal(line.includes("\n"), false);
});
test("drops unknown fields", () => {
  const line = releaseMarker({ kind: "build", ok: true, secret: "x" });
  assert.deepEqual(parseReleaseMarker(line), { kind: "build", ok: true });
});
test("cuts reason to 300 characters", () => {
  const parsed = parseReleaseMarker(releaseMarker({ kind: "update", ok: false, reason: "a".repeat(500) }));
  assert.equal(parsed.reason.length, 300);
});
test("a reason with --> cannot end the comment early", () => {
  const line = releaseMarker({ kind: "update", ok: false, reason: "bad --> <!-- x\nnext" });
  assert.equal(line.includes("\n"), false);
  assert.equal(line.indexOf("-->"), line.length - 3);
  assert.equal(parseReleaseMarker(line).kind, "update");
});
test("finds the line inside a longer comment", () => {
  const text = `Deployed.\n\n${releaseMarker({ kind: "update", ok: true })}\n\nthanks`;
  assert.deepEqual(parseReleaseMarker(text), { kind: "update", ok: true });
});
test("ignores unknown fields when parsing", () => {
  const text = '<!-- factory-release {"kind":"build","ok":true,"extra":1} -->';
  assert.deepEqual(parseReleaseMarker(text), { kind: "build", ok: true });
});
test("rejects bad input", () => {
  assert.equal(parseReleaseMarker("nothing here"), null);
  assert.equal(parseReleaseMarker('<!-- factory-release {"kind":"x","ok":true} -->'), null);
  assert.equal(parseReleaseMarker('<!-- factory-release {"kind":"none","ok":"yes"} -->'), null);
  assert.equal(parseReleaseMarker("<!-- factory-release {nope} -->"), null);
  assert.equal(parseReleaseMarker("<!-- factory-release [1] -->"), null);
});
