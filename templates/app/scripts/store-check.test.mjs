import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkStore, readPngSize } from "./store-check.mjs";

const starting = () =>
  JSON.parse(readFileSync(fileURLToPath(new URL("../apps/mobile/store.config.json", import.meta.url)), "utf8"));
const good = () => ({ width: 1290, height: 2796 });
const shots = (n) => Array.from({ length: n }, (_, i) => `store/screenshots/${i}.png`);
const withInfo = (patch) => {
  const config = starting();
  Object.assign(config.apple.info["en-GB"], patch);
  return config;
};

test("the template's own file passes", () => {
  assert.deepEqual(checkStore(starting(), good), []);
});
const ready = { APP_IPHONE_67: shots(3) };
test("a 31-character title or subtitle passes with 0 screenshots and fails with 3", () => {
  assert.deepEqual(checkStore(withInfo({ title: "a".repeat(31), subtitle: "b".repeat(31) }), good), []);
  assert.deepEqual(checkStore(withInfo({ title: "a".repeat(30), screenshots: ready }), good), []);
  assert.equal(checkStore(withInfo({ title: "a".repeat(31), screenshots: ready }), good).length, 1);
  assert.equal(checkStore(withInfo({ subtitle: "b".repeat(31), screenshots: ready }), good).length, 1);
});
test("screenshots that are not a list are reported, not thrown on", () => {
  assert.deepEqual(checkStore(withInfo({ screenshots: { APP_IPHONE_67: "a.png" } }), good), [
    "The screenshots must be a list.",
  ]);
});
test("100 characters of keywords pass and 101 fail", () => {
  const fit = ["a".repeat(49), "b".repeat(50)]; // 49 + comma + 50
  assert.deepEqual(checkStore(withInfo({ keywords: fit }), good), []);
  assert.equal(checkStore(withInfo({ keywords: ["a".repeat(50), "b".repeat(50)] }), good).length, 1);
});
test("a description over 4000 characters fails", () => {
  assert.equal(checkStore(withInfo({ description: "a".repeat(4001) }), good).length, 1);
});
test("0, 3 and 10 screenshots pass; 2 and 11 fail", () => {
  for (const n of [0, 3, 10]) {
    assert.deepEqual(checkStore(withInfo({ screenshots: { APP_IPHONE_67: shots(n) } }), good), [], String(n));
  }
  for (const n of [1, 2, 11]) {
    assert.equal(checkStore(withInfo({ screenshots: { APP_IPHONE_67: shots(n) } }), good).length, 1, String(n));
  }
});
test("a 1290x2795 screenshot fails and names the file", () => {
  const found = checkStore(withInfo({ screenshots: { APP_IPHONE_67: shots(3) } }), (path) =>
    path.endsWith("1.png") ? { width: 1290, height: 2795 } : good(),
  );
  assert.equal(found.length, 1);
  assert.match(found[0], /1\.png/);
  assert.match(found[0], /1290x2795/);
});
test("a missing or unreadable screenshot fails", () => {
  const found = checkStore(withInfo({ screenshots: { APP_IPHONE_67: shots(3) } }), () => {
    throw new Error("nope");
  });
  assert.equal(found.length, 3);
});
test("review contact and demo fields fail", () => {
  for (const key of ["firstName", "lastName", "phone", "email", "demoUsername", "demoPassword"]) {
    const config = starting();
    config.apple.review[key] = "x";
    assert.ok(
      checkStore(config, good).some((p) => p.includes(key)),
      key,
    );
  }
});
test("privacy and support addresses fail", () => {
  for (const key of ["privacyPolicyUrl", "supportUrl"]) {
    assert.ok(
      checkStore(withInfo({ [key]: "https://x.test" }), good).some((p) => p.includes(key)),
      key,
    );
  }
});
test("an email address anywhere fails, except the reviewer's", () => {
  assert.equal(checkStore(withInfo({ description: "write to me@mail.com" }), good).length, 1);
  const config = starting();
  config.apple.review.notes = "a nested@place.test";
  assert.equal(checkStore(config, good).length, 1);
  config.apple.review.notes = "Sign in as app-review@example.com";
  assert.deepEqual(checkStore(config, good), []);
  config.apple.review.notes = "app-review@example.com and other@x.test";
  assert.equal(checkStore(config, good).length, 1);
});
test("an email address in an object key fails too", () => {
  const config = starting();
  config.apple.review.notes = { "who@mail.test": "x" };
  assert.equal(checkStore(config, good).length, 1);
  config.apple.review.notes = { "app-review@example.com": "x" };
  assert.deepEqual(checkStore(config, good), []);
});
test("readPngSize reads width then height after the signature", () => {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.writeUInt32BE(1290, 16);
  png.writeUInt32BE(2796, 20);
  assert.deepEqual(readPngSize(png), { width: 1290, height: 2796 });
  png[1] = 0;
  assert.throws(() => readPngSize(png));
  assert.throws(() => readPngSize(Buffer.alloc(10)));
});
test("running the script on the template's file exits 0", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./store-check.mjs", import.meta.url))], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
});

test("the app config declares no non-exempt encryption, so Apple does not hold builds for compliance", () => {
  const config = readFileSync(new URL("../apps/mobile/app.config.ts", import.meta.url), "utf8");
  assert.match(config, /config:\s*\{\s*usesNonExemptEncryption:\s*false\s*\}/);
});
