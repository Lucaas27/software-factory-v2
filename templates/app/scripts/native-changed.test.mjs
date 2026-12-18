import assert from "node:assert/strict";
import { test } from "node:test";
import { decideRelease } from "./native-changed.mjs";

test("equal fingerprints give an update", () => {
  assert.equal(decideRelease({ previous: "abc", current: "abc" }), "update");
});
test("different fingerprints give a build", () => {
  assert.equal(decideRelease({ previous: "abc", current: "abd" }), "build");
});
test("a missing previous fingerprint gives a build", () => {
  assert.equal(decideRelease({ previous: null, current: "abc" }), "build");
});
