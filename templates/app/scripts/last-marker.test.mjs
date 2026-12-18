import assert from "node:assert/strict";
import { test } from "node:test";
import { lastMarker } from "./last-marker.mjs";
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
