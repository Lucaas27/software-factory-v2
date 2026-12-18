import assert from "node:assert/strict";
import { test } from "node:test";
import { slug, workerName } from "./names.mjs";

test("workerName normalises", () => {
  assert.equal(workerName("My_App.v2", "staging"), "my-app-v2-staging");
});
test("workerName cuts a long name to 63 without trailing dash", () => {
  const out = workerName(`${"a".repeat(50)}-${"b".repeat(49)}`, "staging");
  assert.ok(out.length <= 63);
  assert.match(out, /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
  assert.ok(out.endsWith("staging"));
  const dashy = workerName(`${"a".repeat(54)}-${"b".repeat(45)}`, "x");
  assert.ok(dashy.length <= 63);
  assert.equal(dashy.endsWith("-"), false);
});
test("workerName is never empty", () => {
  assert.equal(workerName("", ""), "app");
  assert.equal(workerName("___", "---"), "app");
});
test("slug handles dots, capitals, underscores", () => {
  assert.equal(slug("My_App.v2"), "my-app-v2");
  assert.equal(slug("  --Hello World--  "), "hello-world");
});
test("slug cuts a very long name", () => {
  const out = slug(`${"a".repeat(39)}.${"b".repeat(60)}`);
  assert.ok(out.length <= 40);
  assert.equal(out.endsWith("-"), false);
  assert.equal(slug("x".repeat(100)).length, 40);
});

test("slug falls back to app", () => {
  for (const name of ["", "___", "日本語"]) assert.equal(slug(name), "app");
});
test("workerName uses app for an empty base and lowercases the stage", () => {
  assert.equal(workerName("日本語", "staging"), "app-staging");
  assert.equal(workerName("Shop", "Staging"), "shop-staging");
});
