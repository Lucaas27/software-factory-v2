import assert from "node:assert/strict";
import { test } from "node:test";
import { lastMarker, lastProductionMarker } from "./last-marker.mjs";
import { productionMarker } from "./production-marker.mjs";
import { releaseMarker } from "./release-marker.mjs";

const bot = "github-actions[bot]";
const c = (id, commit_id, login, result) => ({ id, commit_id, login, body: releaseMarker(result) });

test("picks the newest marker written by the Actions bot", () => {
  const found = lastMarker(
    [
      c(1, "a", bot, { kind: "build", ok: true, fingerprint: "f1" }),
      c(3, "c", "someone", { kind: "build", ok: true, fingerprint: "evil" }),
      c(2, "b", bot, { kind: "update", ok: true, fingerprint: "f2" }),
    ],
    {},
  );
  assert.equal(found.fingerprint, "f2");
});

test("exclude skips the current commit; only picks one commit", () => {
  const all = [
    c(1, "a", bot, { kind: "update", ok: true, fingerprint: "f1" }),
    c(2, "b", bot, { kind: "none", ok: false }),
  ];
  assert.equal(lastMarker(all, { exclude: "b", needFingerprint: true }).fingerprint, "f1");
  assert.equal(lastMarker(all, { only: "b" }).kind, "none");
  assert.equal(lastMarker(all, { only: "zzz" }), null);
});

test("needFingerprint ignores failed or fingerprint-less markers", () => {
  const all = [
    c(1, "a", bot, { kind: "build", ok: true, fingerprint: "f1" }),
    c(2, "b", bot, { kind: "build", ok: false, fingerprint: "f2" }),
  ];
  assert.equal(lastMarker(all, { needFingerprint: true }).fingerprint, "f1");
});

const p = (id, commit_id, login, result) => ({ id, commit_id, login, body: productionMarker(result) });

test("--production keeps only the Actions bot's successful release markers with a fingerprint", () => {
  const found = lastProductionMarker([
    p(1, "a", bot, { step: "release", ok: true, version: "1.0.0", kind: "build", fingerprint: "f1" }),
    p(2, "b", bot, { step: "release", ok: true, version: "1.0.1", kind: "update", fingerprint: "f2" }),
    p(3, "c", "someone", { step: "release", ok: true, version: "9.9.9", kind: "build", fingerprint: "evil" }),
    p(4, "d", bot, { step: "release", ok: false, version: "1.0.2", kind: "update", fingerprint: "f3" }),
    p(5, "e", bot, { step: "release", ok: true, version: "1.0.3", kind: "none" }),
    p(6, "f", bot, { step: "setup", ok: true }),
    p(7, "g", bot, { step: "restore", ok: true, fingerprint: "f4" }),
    c(8, "h", bot, { kind: "build", ok: true, fingerprint: "staging" }),
  ]);
  assert.equal(found.fingerprint, "f2");
  assert.equal(found.version, "1.0.1");
});

test("--production finds nothing when no release has succeeded", () => {
  assert.equal(lastProductionMarker([c(1, "a", bot, { kind: "build", ok: true, fingerprint: "s" })]), null);
  assert.equal(lastProductionMarker([]), null);
});
