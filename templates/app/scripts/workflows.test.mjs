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

test("every workflow parses and declares permissions, also on every job", () => {
  for (const n of NAMES) {
    assert.ok(docs[n]?.jobs, `${n}.yml has jobs`);
    assert.ok(docs[n].permissions, `${n}.yml declares permissions`);
    for (const [id, job] of Object.entries(docs[n].jobs)) {
      assert.ok(job.permissions, `${n}.yml job ${id} declares permissions`);
    }
  }
});

test("no workflow uses pull_request_target", () => {
  for (const n of NAMES) assert.doesNotMatch(text[n], /pull_request_target/, n);
});

test("staging.yml: the release job only reads, the marker job alone writes and always runs", () => {
  const { release, marker, ...others } = docs.staging.jobs;
  assert.deepEqual(Object.keys(others), []);
  assert.equal(release.permissions.contents, "read");
  assert.equal(marker.permissions.contents, "write");
  assert.equal(marker.if, "always()");
  assert.ok([marker.needs].flat().includes("release"));
  const checkout = release.steps.find((s) => s.uses?.startsWith("actions/checkout"));
  assert.equal(checkout.with["persist-credentials"], false);
  for (const n of NAMES) {
    for (const [id, job] of Object.entries(docs[n].jobs)) {
      if (n === "staging" && id === "marker") continue;
      assert.notEqual(job.permissions.contents, "write", `${n}.yml job ${id}`);
    }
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
    assert.doesNotMatch(
      kept,
      /apps\/web|@app\/web|workers\.dev|steps\.web|outputs\.preview|build:staging/,
      `${n}.yml: web leftovers`,
    );
    const jobs = doc.jobs;
    for (const [id, job] of Object.entries(jobs)) {
      for (const target of [job.needs ?? []].flat()) assert.ok(jobs[target], `${n}.yml ${id} needs missing ${target}`);
      const json = JSON.stringify(job);
      const ids = new Set((job.steps ?? []).map((s) => s.id).filter(Boolean));
      for (const [, ref] of json.matchAll(/steps\.([\w-]+)\./g))
        assert.ok(ids.has(ref), `${n}.yml ${id}: steps.${ref} missing`);
      for (const [, ref] of json.matchAll(/needs\.([\w-]+)\./g))
        assert.ok(jobs[ref], `${n}.yml ${id}: needs.${ref} missing`);
    }
  }
});

test("every eas, expo, fingerprint and build step sets APP_VARIANT=staging", () => {
  const needs = /eas-cli|npx expo|expo export|fingerprint\.mjs|vite build|build:staging/;
  let seen = 0;
  for (const n of NAMES) {
    for (const step of steps(docs[n])) {
      if (!step.run || !needs.test(step.run)) continue;
      seen += 1;
      const set = step.env?.APP_VARIANT === "staging" || /APP_VARIANT=staging/.test(step.run);
      assert.ok(set, `${n}.yml step "${step.name}" must set APP_VARIANT=staging`);
    }
  }
  assert.ok(seen >= 4, "found the build, fingerprint and eas steps");
});

test("steps that pipe use bash with pipefail", () => {
  const decide = [...steps(docs.staging)].find((s) => s.id === "decide");
  assert.equal(decide.shell, "bash");
});

test("staging.yml reads the marker and the release decision from the scripts", () => {
  assert.match(text.staging, /native-changed\.mjs/);
  assert.match(text.staging, /release-marker\.mjs/);
  assert.match(text.staging, /last-marker\.mjs/);
});

function walk(node, visit, path = []) {
  visit(node, path);
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) walk(value, visit, [...path, key]);
  }
}

test("status check functions appear only in if: values", () => {
  for (const n of NAMES) {
    walk(docs[n], (value, path) => {
      if (typeof value !== "string" || path.at(-1) === "if") return;
      assert.doesNotMatch(value, /\b(always|cancelled|success|failure)\(\)/, `${n}.yml at ${path.join(".")}`);
    });
  }
});

test("steps that pipe run under bash, so pipefail is on", () => {
  for (const n of NAMES) {
    for (const step of steps(docs[n])) {
      if (!step.run || !/[^|]\|[^|]/.test(step.run)) continue;
      assert.equal(
        step.shell ?? docs[n].defaults?.run?.shell,
        "bash",
        `${n}.yml step "${step.name ?? step.run.slice(0, 30)}"`,
      );
    }
  }
});

test("run blocks read steps and needs outputs only through env", () => {
  for (const n of NAMES) {
    for (const step of steps(docs[n])) {
      if (step.run) assert.doesNotMatch(step.run, /\$\{\{\s*(?:steps|needs)\./, `${n}.yml: ${step.name}`);
    }
  }
});

test("every needs.release.outputs reference is a declared output", () => {
  const declared = Object.keys(docs.staging.jobs.release.outputs);
  for (const [, name] of text.staging.matchAll(/needs\.release\.outputs\.(\w+)/g)) {
    assert.ok(declared.includes(name), `output ${name} is declared`);
  }
});

test("ci.yml uses no secret and writes nothing: pull requests run code nobody has reviewed yet", () => {
  assert.doesNotMatch(text.ci, /secrets\./);
  assert.doesNotMatch(text.ci, /pull_request_target/);
  assert.deepEqual(Object.keys(docs.ci.jobs), ["check"]);
  assert.deepEqual(docs.ci.permissions, { contents: "read" });
  assert.deepEqual(docs.ci.jobs.check.permissions, { contents: "read" });
});

test("no workflow can write to a pull request", () => {
  for (const n of NAMES) {
    assert.notEqual(docs[n].permissions["pull-requests"], "write", `${n}.yml top level`);
    for (const [id, job] of Object.entries(docs[n].jobs)) {
      assert.notEqual(job.permissions["pull-requests"], "write", `${n}.yml job ${id}`);
    }
  }
});

test("setup-staging.yml starts staging.yml in its own job, and only that job can write actions", () => {
  assert.ok("workflow_dispatch" in docs.staging.on, "staging.yml can be started by hand");
  const { setup, "start-staging": start, ...others } = docs["setup-staging"].jobs;
  assert.deepEqual(Object.keys(others), []);
  assert.equal(start.needs, "setup");
  assert.equal(start.permissions.actions, "write");
  assert.equal(setup.permissions.actions, undefined);
  assert.ok(
    start.steps.every((s) => !s.uses),
    "it runs no repository code",
  );
  assert.match(start.steps.map((s) => s.run).join("\n"), /gh workflow run staging\.yml/);
  for (const n of NAMES) {
    for (const [id, job] of Object.entries(docs[n].jobs)) {
      if (n === "setup-staging" && id === "start-staging") continue;
      assert.notEqual(job.permissions.actions, "write", `${n}.yml job ${id}`);
    }
  }
});

test("the marker job installs and deploys nothing", () => {
  for (const step of docs.staging.jobs.marker.steps) {
    assert.doesNotMatch(step.run ?? "", /npm (?:ci|install)|\beas\b|eas-cli|wrangler/, step.name);
  }
});

test("the marker is built in a step without the token and posted by another", () => {
  const all = docs.staging.jobs.marker.steps;
  const build = all.find((s) => /release-marker\.mjs/.test(s.run ?? ""));
  const post = all.find((s) => /gh api/.test(s.run ?? ""));
  assert.ok(build && post && build !== post);
  assert.equal(build.env?.GH_TOKEN, undefined);
  assert.ok(post.env?.GH_TOKEN);
});
