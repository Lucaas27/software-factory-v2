import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const NAMES = ["ci", "staging", "setup-staging", "e2e"];
const dir = new URL("../.github/workflows/", import.meta.url);
const text = Object.fromEntries(NAMES.map((n) => [n, readFileSync(new URL(`${n}.yml`, dir), "utf8")]));
const docs = Object.fromEntries(NAMES.map((n) => [n, parse(text[n])]));

function* steps(doc) {
  for (const job of Object.values(doc.jobs)) yield* job.steps ?? [];
}

test("every workflow parses and declares permissions", () => {
  for (const n of NAMES) {
    assert.ok(docs[n]?.jobs, `${n}.yml has jobs`);
    assert.ok(docs[n].permissions, `${n}.yml declares permissions`);
  }
});

test("every action is pinned by version tag", () => {
  const thirdParty = new Set();
  for (const n of NAMES) {
    for (const [, ref] of text[n].matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) {
      assert.match(ref, /^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@v\d+(\.\d+){0,2}$/, `${n}.yml: ${ref}`);
      if (!ref.startsWith("actions/")) thirdParty.add(ref);
    }
  }
  if (thirdParty.size > 0) console.log(`third-party actions: ${[...thirdParty].join(", ")}`);
});

test("run blocks never contain untrusted expressions or secrets", () => {
  for (const n of NAMES) {
    for (const step of steps(docs[n])) {
      if (!step.run) continue;
      assert.doesNotMatch(step.run, /\$\{\{[^}]*(github\.event\.|github\.head_ref)/, `${n}.yml: ${step.name}`);
      assert.doesNotMatch(step.run, /\$\{\{\s*secrets\./, `${n}.yml: ${step.name}`);
    }
  }
});

test("dropping the lines marked # web leaves valid YAML", () => {
  for (const n of NAMES) {
    const kept = text[n]
      .split("\n")
      .filter((line) => !/#\s*web\s*$/.test(line))
      .join("\n");
    const doc = parse(kept);
    assert.ok(doc.jobs, `${n}.yml still has jobs`);
    assert.doesNotMatch(kept, /vite build|playwright|e2e -w @app\/web/, `${n}.yml: web leftovers`);
  }
});

test("every eas, expo, fingerprint and build step in staging.yml sets APP_VARIANT=staging", () => {
  const needs = /eas-cli|npx expo|expo export|fingerprint\.mjs|vite build|build:staging/;
  let seen = 0;
  for (const step of steps(docs.staging)) {
    if (!step.run || !needs.test(step.run)) continue;
    seen += 1;
    const set = step.env?.APP_VARIANT === "staging" || /APP_VARIANT=staging/.test(step.run);
    assert.ok(set, `step "${step.name}" must set APP_VARIANT=staging`);
  }
  assert.ok(seen >= 3, "found the build, fingerprint and eas steps");
});

test("staging.yml reads the marker and the release decision from the scripts", () => {
  assert.match(text.staging, /native-changed\.mjs/);
  assert.match(text.staging, /release-marker\.mjs/);
  assert.match(text.staging, /last-marker\.mjs/);
});
