import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReleaseMarker, releaseMarker } from "./release-marker.mjs";

test("round trips through parse", () => {
  const result = { kind: "update", ok: true, preview: "https://x.dev/p", reason: "fine", fingerprint: "abc" };
  assert.deepEqual(parseReleaseMarker(releaseMarker(result)), result);
});
test("the phone steps still to do round trip, and only known ones are kept", () => {
  const result = { kind: "none", ok: false, waiting: ["app_store_connect_key", "expo_project"] };
  assert.deepEqual(parseReleaseMarker(releaseMarker(result)), result);
  assert.throws(() => releaseMarker({ kind: "none", ok: false, waiting: ["something_else"] }));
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

test("raw U+2028 and U+2029 in a reason round trip", () => {
  for (const ch of ["\u2028", "\u2029"]) {
    const line = releaseMarker({ kind: "update", ok: false, reason: `a${ch}b` });
    assert.equal(line.includes(ch), false);
    assert.equal(parseReleaseMarker(line).reason, `a${ch}b`);
  }
  const raw = `<!-- factory-release {"kind":"none","ok":true,"reason":"a\u2028b"} -->`;
  assert.equal(parseReleaseMarker(raw).reason, "a\u2028b");
});
test("preview must be an https URL of at most 500 characters", () => {
  const mk = (preview) => `<!-- factory-release ${JSON.stringify({ kind: "update", ok: true, preview })} -->`;
  assert.equal(parseReleaseMarker(mk("https://x.dev/p")).preview, "https://x.dev/p");
  assert.equal(parseReleaseMarker(mk("javascript:alert(1)")), null);
  assert.equal(parseReleaseMarker(mk("http://x.dev/p")), null);
  assert.equal(parseReleaseMarker(mk("not a url")), null);
  assert.equal(parseReleaseMarker(mk(`https://x.dev/${"a".repeat(500)}`)), null);
});
test("phonePreview, the phone app as a web page, is an https URL like preview", () => {
  const mk = (phonePreview) => `<!-- factory-release ${JSON.stringify({ kind: "none", ok: false, phonePreview })} -->`;
  assert.equal(parseReleaseMarker(mk("https://x.dev/")).phonePreview, "https://x.dev/");
  assert.equal(parseReleaseMarker(mk("javascript:alert(1)")), null);
  assert.equal(parseReleaseMarker(mk("http://x.dev/")), null);
  assert.equal(
    releaseMarker({ kind: "none", ok: false, phonePreview: "https://p.dev" }).includes("https://p.dev"),
    true,
  );
  assert.throws(() => releaseMarker({ kind: "none", ok: true, phonePreview: "javascript:x" }));
});
test("fingerprint is at most 128 characters", () => {
  const mk = (fingerprint) => `<!-- factory-release ${JSON.stringify({ kind: "build", ok: true, fingerprint })} -->`;
  assert.equal(parseReleaseMarker(mk("f".repeat(128))).fingerprint, "f".repeat(128));
  assert.equal(parseReleaseMarker(mk("f".repeat(129))), null);
});
test("releaseMarker throws on invalid input", () => {
  assert.throws(() => releaseMarker({ kind: "x", ok: true }));
  assert.throws(() => releaseMarker({ kind: "none", ok: "yes" }));
  assert.throws(() => releaseMarker({ kind: "none", ok: true, preview: 5 }));
  assert.throws(() => releaseMarker({ kind: "none", ok: true, reason: 5 }));
  assert.throws(() => releaseMarker({ kind: "none", ok: true, preview: "javascript:x" }));
  assert.throws(() => releaseMarker({ kind: "none", ok: true, fingerprint: "f".repeat(129) }));
});
test("the last marker in the text wins", () => {
  const text = `${releaseMarker({ kind: "build", ok: true })}\n> quoted\n${releaseMarker({ kind: "update", ok: false })}`;
  assert.equal(parseReleaseMarker(text).kind, "update");
});
