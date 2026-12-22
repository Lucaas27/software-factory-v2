import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { parse } from "yaml";

const NAMES = ["ci", "staging", "setup-staging", "e2e", "setup-production", "release", "restore-database"];
// phone-start
NAMES.push("store-review", "setup-signing");
// phone-end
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
      if (
        (n === "staging" ||
          n === "setup-production" ||
          n === "release" ||
          n === "restore-database" ||
          n === "store-review") &&
        id === "marker"
      )
        continue;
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
    // A repository made from the template has no markers left, so there is nothing to drop.
    if (!/#\s*web\s*$/m.test(text[n])) continue;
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

// phone-start
test("setup-signing.yml starts by hand only, runs the signing script, and gives the secrets to that step alone", () => {
  const doc = docs["setup-signing"];
  assert.equal(doc.on, "workflow_dispatch");
  const all = [...steps(doc)];
  const run = all.find((s) => s.id === "signing");
  assert.ok(run, "a signing step");
  assert.match(run.run, /node scripts\/ios-signing\.mjs staging production/);
  for (const name of ["EXPO_TOKEN", "APP_STORE_CONNECT_KEY", "APP_STORE_CONNECT_KEY_ID", "APP_STORE_CONNECT_ISSUER"]) {
    assert.equal(run.env[name], `\${{ secrets.${name} }}`);
    const holders = all.filter((s) => JSON.stringify(s.env ?? {}).includes(`secrets.${name}`));
    assert.deepEqual(holders, [run], name);
  }
  // Never two at once: both would try to make a certificate.
  assert.equal(doc.concurrency.group, "signing");
  assert.equal(doc.concurrency["cancel-in-progress"], false);
  assert.equal(doc.jobs.signing.permissions.contents, "read");
  assert.equal(all[0].with["persist-credentials"], false);
});

test("staging.yml publishes the phone app as a web page with the design, and its failure stops nothing", () => {
  const { release, marker } = docs.staging.jobs;
  const step = release.steps.find((s) => s.id === "phone_preview");
  assert.ok(step, "a phone_preview step");
  // A preview that could not be made must not hold up staging or turn it red.
  assert.equal(step["continue-on-error"], true);
  assert.equal(step.env.APP_VARIANT, "staging");
  assert.equal(step.env.CLOUDFLARE_API_TOKEN, "${{ secrets.CLOUDFLARE_API_TOKEN }}");
  assert.equal(step.env.EXPO_TOKEN, undefined);
  assert.match(step.run, /expo export --platform web/);
  assert.match(step.run, /design/);
  assert.match(step.run, /wrangler deploy --config wrangler\.preview\.jsonc/);
  assert.match(step.run, /phone_preview|url=/);
  // Before the App Store key check, so it runs while the phone build still waits for Apple.
  const at = (id) => release.steps.findIndex((s) => s.id === id);
  assert.ok(at("phone_preview") < at("asc"));
  assert.equal(release.outputs.phone_preview, "${{ steps.phone_preview.outputs.url }}");
  const build = marker.steps.find((s) => s.id === "build");
  assert.equal(build.env.PHONE_PREVIEW, "${{ needs.release.outputs.phone_preview }}");
  assert.match(build.run, /phonePreview/);
  const config = readFileSync(new URL("../apps/mobile/wrangler.preview.jsonc", import.meta.url), "utf8");
  // The factory fills the slug in, so only the end of the name is the same in every repository.
  assert.match(config, /"name": "[^"]+-phone-staging"/);
  assert.match(config, /"directory": "\.\/dist"/);
  assert.match(config, /single-page-application/);
});

test("every eas, expo, fingerprint and build step sets APP_VARIANT for its own stage", () => {
  const needs = /eas-cli|npx expo|expo export|fingerprint\.mjs|vite build|build:staging/;
  let seen = 0;
  for (const n of NAMES) {
    for (const step of steps(docs[n])) {
      if (!step.run || !needs.test(step.run)) continue;
      seen += 1;
      const stage = n === "release" || n === "store-review" ? "production" : "staging";
      const set = step.env?.APP_VARIANT === stage || new RegExp(`APP_VARIANT=${stage}`).test(step.run);
      assert.ok(set, `${n}.yml step "${step.name}" must set APP_VARIANT=${stage}`);
    }
  }
  assert.ok(seen >= 4, "found the build, fingerprint and eas steps");
});
// phone-end

// phone-start
test("dropping the phone lines and blocks leaves valid YAML with no phone step left", () => {
  for (const n of NAMES) {
    let skipping = false;
    const kept = text[n]
      .split("\n")
      .filter((line) => {
        if (/^\s*#\s*phone-start\s*$/.test(line)) skipping = true;
        const drop = skipping || /#\s*phone\s*$/.test(line);
        if (/^\s*#\s*phone-end\s*$/.test(line)) skipping = false;

        return !drop;
      })
      .join("\n");
    if (kept === text[n]) continue;
    const doc = parse(kept);
    assert.ok(doc.jobs, `${n}.yml still has jobs`);
    assert.doesNotMatch(kept, /eas-cli|EXPO|APP_STORE|apps\/mobile|native-changed|maestro/i, `${n}.yml`);
    for (const [id, job] of Object.entries(doc.jobs)) {
      for (const target of [job.needs ?? []].flat()) assert.ok(doc.jobs[target], `${n}.yml ${id} needs ${target}`);
      const ids = new Set((job.steps ?? []).map((step) => step.id).filter(Boolean));
      for (const [, ref] of JSON.stringify(job).matchAll(/steps\.([\w-]+)\./g))
        assert.ok(ids.has(ref), `${n}.yml ${id}: steps.${ref} missing`);
    }
  }
});
// phone-end

// phone-start
test("steps that pipe use bash with pipefail", () => {
  const decide = [...steps(docs.staging)].find((s) => s.id === "decide");
  assert.equal(decide.shell, "bash");
});
// phone-end

// phone-start
test("staging.yml names the phone steps still to do when the App Store Connect key is missing", () => {
  const summary = docs.staging.jobs.release.steps.find((s) => s.id === "summary");
  const out = (config) => {
    const root = mkdtempSync(`${tmpdir()}/staging-summary-`);
    try {
      mkdirSync(`${root}/apps/mobile`, { recursive: true });
      writeFileSync(`${root}/apps/mobile/app.config.ts`, config);
      spawnSync("bash", ["-c", summary.run], {
        cwd: root,
        env: {
          ...process.env,
          CHECK: "success",
          API: "success",
          WEB: "success",
          READY: "false",
          PHONE: "skipped",
          KIND: "",
          GITHUB_OUTPUT: `${root}/output`,
        },
      });
      return readFileSync(`${root}/output`, "utf8");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const fresh = out('url: "https://u.expo.dev/EAS_PROJECT_ID_PLACEHOLDER"');
  // Not ok, so no production release is proposed for a phone app with no phone build.
  assert.match(fresh, /^ok=false$/m);
  assert.match(fresh, /^waiting=app_store_connect_key,expo_project$/m);
  const linked = out('url: "https://u.expo.dev/1234abcd-0000-4000-8000-000000000000"');
  assert.match(linked, /^waiting=app_store_connect_key$/m);
  const ready = docs.staging.jobs.marker.steps.find((s) => s.id === "build");
  assert.match(ready.run, /waiting/);
  assert.ok("waiting" in docs.staging.jobs.release.outputs);
});

test("staging.yml reads the marker and the release decision from the scripts", () => {
  assert.match(text.staging, /native-changed\.mjs/);
  assert.match(text.staging, /release-marker\.mjs/);
  assert.match(text.staging, /last-marker\.mjs/);
});
// phone-end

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

function commands(doc) {
  return [...steps(doc)].map((s) => s.run ?? "").join("\n");
}

test("setup-production.yml starts by hand only, with a required marker_sha, and reads only", () => {
  const doc = docs["setup-production"];
  assert.deepEqual(Object.keys(doc.on), ["workflow_dispatch"]);
  assert.equal(doc.on.workflow_dispatch.inputs.marker_sha.required, true);
  assert.deepEqual(doc.permissions, { contents: "read" });
  assert.doesNotMatch(text["setup-production"], /pull_request/);
  for (const [id, job] of Object.entries(doc.jobs)) {
    assert.equal(job.permissions.contents, id === "marker" ? "write" : "read", `job ${id}`);
  }
});

test("setup-production.yml shares the production concurrency group and never cancels a run", () => {
  assert.deepEqual(docs["setup-production"].concurrency, { group: "production", "cancel-in-progress": false });
});

test("setup-production.yml validates marker_sha first, through env, with full history", () => {
  const { setup } = docs["setup-production"].jobs;
  const checkout = setup.steps.find((s) => s.uses?.startsWith("actions/checkout"));
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(checkout.with["persist-credentials"], false);
  const first = setup.steps.find((s) => s.run);
  assert.equal(first.env.MARKER_SHA, "${{ inputs.marker_sha }}");
  assert.match(first.run, /\^\[0-9a-f\]\{40\}\$/);
  assert.match(first.run, /git merge-base --is-ancestor "\$MARKER_SHA" origin\/main/);
  // The run then works on marker_sha, so the version that is deployed is the one that was checked and proposed.
  assert.match(first.run, /git checkout --detach "\$MARKER_SHA"/);
  assert.ok(first.run.indexOf("is-ancestor") < first.run.indexOf("checkout --detach"), "check before checking out");
  assert.doesNotMatch(first.run, /checkout[^\n]*GITHUB_SHA/);
  for (const step of steps(docs["setup-production"])) {
    assert.doesNotMatch(step.run ?? "", /\$\{\{\s*inputs\./, "inputs reach run scripts through env only");
  }
});

test("setup-production.yml posts its marker on marker_sha, from a job with no install", () => {
  const { setup, marker } = docs["setup-production"].jobs;
  assert.ok([marker.needs].flat().includes("setup"));
  assert.equal(marker.if, "always()");
  const all = marker.steps;
  const build = all.find((s) => /production-marker\.mjs/.test(s.run ?? ""));
  const post = all.find((s) => /gh api/.test(s.run ?? ""));
  assert.ok(build && post && build !== post);
  assert.equal(build.env?.GH_TOKEN, undefined);
  assert.ok(post.env?.GH_TOKEN);
  assert.match(post.run, /commits\/\$MARKER_SHA\/comments/);
  assert.doesNotMatch(post.run, /GITHUB_SHA/);
  assert.match(build.run, /step: "setup"|--arg step setup|"setup"/);
  for (const step of all) {
    assert.doesNotMatch(step.run ?? "", /npm (?:ci|install)|wrangler|eas-cli/, step.name);
  }
  assert.equal(setup.steps.find((s) => s.uses?.startsWith("actions/checkout")).with["persist-credentials"], false);
});

test("setup-production.yml touches only production names and configs", () => {
  const run = commands(docs["setup-production"]);
  assert.doesNotMatch(run, /staging/);
  for (const line of run.split("\n").filter((l) => /wrangler (deploy\b|d1 create|r2 bucket create|secret)/.test(l))) {
    assert.match(line, /production|\$DB|\$BUCKET|\$API|\$WEB|\$CONFIG|\$ID/, line);
  }
  for (const line of run.split("\n").filter((l) => /wrangler deploy\b(?!ments)/.test(l))) {
    assert.match(line, /--config (wrangler\.production\.jsonc|"\$CONFIG")/, line);
  }
  assert.match(run, /names\.mjs worker "[a-z0-9{}-]+" production/);
  assert.match(run, /production-database-id/);
  assert.match(run, /npm run build -w @app\/web/);
});

test("both production wrangler configs name the {{slug}} production resources", () => {
  const api = readFileSync(new URL("../apps/api/wrangler.production.jsonc", import.meta.url), "utf8");
  assert.match(api, /"name": "[a-z0-9{}-]+-api-production"/);
  assert.match(api, /"database_name": "[a-z0-9{}-]+-production"/);
  assert.match(api, /"database_id": "production-database-id"/);
  assert.match(api, /"bucket_name": "[a-z0-9{}-]+-production-files"/);
  assert.match(api, /"AUTH_ENABLED": "false"/);
  assert.doesNotMatch(api, /staging/);
  const web = readFileSync(new URL("../apps/web/wrangler.production.jsonc", import.meta.url), "utf8");
  assert.match(web, /"name": "[a-z0-9{}-]+-web-production"/);
  assert.doesNotMatch(web, /staging/);
  assert.ok(existsSync(new URL("../apps/web/wrangler.production.jsonc", import.meta.url)));
});

test("both api wrangler configs switch Workers Logs on", () => {
  for (const f of ["wrangler.jsonc", "wrangler.production.jsonc"]) {
    const api = readFileSync(new URL(`../apps/api/${f}`, import.meta.url), "utf8");
    const config = parse(api.replace(/^\s*\/\/.*$/gm, ""));
    assert.equal(config.observability?.enabled, true, f);
  }
});

test("setup-production.yml deploys only on the run that created the database, or when redeploy is set", () => {
  const doc = docs["setup-production"];
  const { setup } = doc.jobs;
  const redeploy = doc.on.workflow_dispatch.inputs.redeploy;
  assert.equal(redeploy.type, "boolean");
  assert.equal(redeploy.default, false);
  assert.notEqual(redeploy.required, true);
  const resources = setup.steps.find((s) => s.id === "resources");
  assert.match(resources.run, /CREATED=true/);
  assert.match(resources.run, /CREATED=false/);
  // One write at the end, so the output holds a single value.
  assert.equal((resources.run.match(/>> "\$GITHUB_OUTPUT"/g) ?? []).length, 1);
  for (const id of ["api", "web"]) {
    const step = setup.steps.find((s) => s.id === id);
    assert.equal(step.env.CREATED, "${{ steps.resources.outputs.created }}", id);
    assert.equal(step.env.REDEPLOY, "${{ inputs.redeploy }}", id);
    assert.match(step.run, /\[ "\$CREATED" != true \] && \[ "\$REDEPLOY" != true \]/, id);
    assert.match(step.run, /never deploys|left as it is/, id);
    assert.doesNotMatch(step.run, /deployments list/, id);
  }
  const secrets = setup.steps.find((s) => s.id === "secrets");
  assert.equal(secrets.if, undefined, "secrets are set whether or not the deploy ran");
  assert.match(secrets.run, /secret put BETTER_AUTH_SECRET/);
});

test("setup-production.yml reasons cover checkout, node and install, so they are not misread", () => {
  const { setup } = docs["setup-production"].jobs;
  const ids = new Set(setup.steps.map((s) => s.id));
  for (const id of ["checkout", "node", "install"]) assert.ok(ids.has(id), `step ${id} has an id`);
  const summary = setup.steps.find((s) => s.id === "summary");
  const text = JSON.stringify(summary.env);
  for (const id of ["checkout", "node", "install"]) assert.match(text, new RegExp(`steps\\.${id}\\.outcome`));
  const run = summary.run;
  assert.ok(run.indexOf("$CHECKOUT") < run.indexOf("$VALIDATE"), "checkout is checked before validate");
  assert.ok(run.indexOf("$INSTALL") < run.indexOf("$RESOURCES"), "install is checked before the database");
});

const release = docs.release;
const rel = release.jobs.release;
const at = (id) => rel.steps.findIndex((s) => s.id === id);
const stepOf = (id) => rel.steps.find((s) => s.id === id);

test("release.yml starts by hand only, with required sha and version, and the marker job alone writes", () => {
  assert.deepEqual(Object.keys(release.on), ["workflow_dispatch"]);
  const { inputs } = release.on.workflow_dispatch;
  assert.deepEqual(Object.keys(inputs).sort(), ["sha", "version"]);
  assert.equal(inputs.sha.required, true);
  assert.equal(inputs.version.required, true);
  assert.deepEqual(release.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(release.jobs).sort(), ["marker", "release"]);
  assert.equal(rel.permissions.contents, "read");
  assert.equal(release.jobs.marker.permissions.contents, "write");
  assert.equal(release.jobs.marker.if, "always()");
});

test("release.yml shares the production concurrency group and never cancels a run", () => {
  assert.deepEqual(release.concurrency, { group: "production", "cancel-in-progress": false });
});

test("release.yml validates sha and version in its very first step, through env", () => {
  const first = rel.steps[0];
  assert.equal(first.id, "validate");
  assert.equal(first.env.SHA, "${{ inputs.sha }}");
  assert.equal(first.env.VERSION, "${{ inputs.version }}");
  assert.match(first.run, /\^\[0-9a-f\]\{40\}\$/);
  assert.match(first.run, /\^\[0-9\]\{1,6\}\\\.\[0-9\]\{1,6\}\\\.\[0-9\]\{1,6\}\$/);
  // Nothing that uses an input comes before it.
  for (const step of rel.steps.slice(1)) assert.ok(rel.steps.indexOf(step) > 0);
  for (const step of steps(release)) {
    assert.doesNotMatch(step.run ?? "", /\$\{\{\s*inputs\./, "inputs reach run scripts through env only");
  }
});

test("release.yml checks out exactly the input sha without credentials and refuses a commit off main before installing", () => {
  const checkout = stepOf("checkout");
  assert.equal(checkout.with.ref, "${{ inputs.sha }}");
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(checkout.with["persist-credentials"], false);
  assert.match(stepOf("ancestor").run, /git merge-base --is-ancestor "\$SHA" origin\/main/);
  assert.equal(stepOf("ancestor").env.SHA, "${{ inputs.sha }}");
  assert.ok(at("validate") < at("checkout") && at("checkout") < at("ancestor") && at("ancestor") < at("install"));
});

test("release.yml orders check, restore point, migrations, deploys, live checks, rollback, then the phone", () => {
  const order = ["install", "check", "restore", "migrate", "api", "web", "live", "rollback", "summary"];
  for (const id of order) assert.ok(at(id) >= 0, `step ${id} exists`);
  for (let i = 1; i < order.length; i += 1)
    assert.ok(at(order[i - 1]) < at(order[i]), `${order[i - 1]} before ${order[i]}`);
  assert.ok(at("phone_update") > at("rollback") && at("phone_update") < at("summary")); // phone
  assert.ok(at("phone_build") > at("rollback") && at("phone_build") < at("summary")); // phone
  assert.match(stepOf("restore").run, /d1 time-travel info "\$DB" --json/);
  assert.match(stepOf("restore").run, /deployments list --name "\$API" --json/);
  assert.match(stepOf("restore").run, /deployments list --name "\$WEB" --json/);
  assert.match(stepOf("migrate").run, /d1 migrations apply "\$DB" --remote/);
});

test("release.yml restore step fails closed: no command substitution inside an output echo, empty versions stop it", () => {
  const { run } = stepOf("restore");
  for (const line of run.split("\n").filter((l) => /GITHUB_OUTPUT/.test(l))) assert.doesNotMatch(line, /\$\(/, line);
  assert.match(run, /API_PREV=\$\(/);
  assert.match(run, /\[ -n "\$API_PREV" \] \|\| \{/);
  assert.match(run, /\[ -n "\$WEB_PREV" \] \|\| \{/);
  // The bookmark is written only once everything has been read.
  assert.ok(run.indexOf("bookmark=") > run.indexOf("WEB_PREV=$("));
  assert.doesNotMatch(run, /update:list/);
});

test("release.yml keeps the job under 70 minutes", () => {
  assert.equal(rel["timeout-minutes"], 70);
});

test("release.yml scopes secrets to the steps that use them", () => {
  for (const id of ["decide", "keys"]) assert.equal(stepOf(id).env?.CLOUDFLARE_API_TOKEN, undefined, id); // phone
  assert.equal(stepOf("decide").env.APP_STORE_CONNECT_KEY, undefined); // phone
  assert.equal(stepOf("decide").env.EXPO_TOKEN, undefined); // phone
  assert.equal(stepOf("webbuild").env.CLOUDFLARE_API_TOKEN, undefined);
  assert.ok(stepOf("web").env.CLOUDFLARE_API_TOKEN);
  assert.equal(stepOf("phone_update").env.APP_STORE_CONNECT_KEY, undefined); // phone
  assert.equal(stepOf("rollback").env.EXPO_TOKEN, undefined);
  assert.equal(stepOf("restore").env.EXPO_TOKEN, undefined);
  for (const step of rel.steps) {
    if (["keys", "phone_build"].includes(step.id)) continue;
    assert.doesNotMatch(JSON.stringify(step.env ?? {}), /secrets\.APP_STORE_CONNECT/, step.id);
  }
  assert.match(JSON.stringify(stepOf("keys").env), /APP_STORE_CONNECT_KEY/); // phone
});

test("release.yml only deploys with production configs and never restores the database", () => {
  const run = commands(release);
  assert.doesNotMatch(run, /staging/);
  assert.doesNotMatch(run, /time-travel restore|d1 execute/);
  for (const line of run.split("\n").filter((l) => /wrangler deploy\b(?!ments)/.test(l))) {
    assert.match(line, /--config (wrangler\.production\.jsonc|apps\/api\/wrangler\.production\.tmp\.jsonc)/, line);
  }
  assert.match(run, /production-database-id/);
});

test("release.yml rolls back only a Worker whose deploy ran, and only when the live check did not pass", () => {
  const rollback = stepOf("rollback");
  assert.match(rollback.if, /steps\.api\.outputs\.attempted == 'true'/);
  assert.match(rollback.if, /steps\.live\.outcome != 'success'/);
  assert.match(stepOf("api").run, /attempted=true[\s\S]*wrangler deploy/);
  assert.match(rollback.run, /wrangler rollback "\$2" --name "\$1"/);
  assert.equal(rollback.env.API_PREV, "${{ steps.restore.outputs.api_prev }}");
  assert.equal(rollback.env.API_ATTEMPTED, "${{ steps.api.outputs.attempted }}");
  assert.match(rollback.run, /\[ "\$API_ATTEMPTED" = true \]/);
  assert.doesNotMatch(rollback.run, /d1 |time-travel|eas-cli/);
  assert.match(rollback.run, /nothing/);
  assert.ok(at("live") < at("rollback"));
});

test("release.yml marks a rollback only when its commands worked, and says when nothing could be put back", () => {
  const { run } = stepOf("summary");
  assert.match(run, /ROLLBACK" = success \] && \[ "\$ROLLBACK_RESULT" = done \]; then ROLLED_BACK=true/);
  assert.match(run, /There was no previous version to put back/);
  assert.match(run, /could not be put back/);
});

// phone-start
test("release.yml ships the phone only after the live check passed, from the last production release marker", () => {
  const decide = stepOf("decide");
  assert.equal(decide.shell, "bash");
  assert.match(decide.run, /last-marker\.mjs --production/);
  assert.match(decide.run, /native-changed\.mjs/);
  const update = stepOf("phone_update");
  const build = stepOf("phone_build");
  for (const step of [update, build]) {
    assert.match(step.if, /steps\.live\.outcome == 'success'/);
    assert.equal(step.env.APP_VARIANT, "production");
  }
  assert.match(update.if, /kind == 'update'/);
  assert.match(build.if, /kind == 'build'/);
  assert.match(update.run, /eas-cli update --branch production --message "v\$VERSION"/);
  assert.match(build.run, /eas-cli build --platform ios --profile production --non-interactive --auto-submit/);
  assert.equal(update.env.VERSION, "${{ inputs.version }}");
  assert.match(stepOf("summary").run, /OUT_FP="\$FINGERPRINT"/);
});

test("phone builds fill in the submit profile first, so sending to TestFlight never stops to ask", () => {
  // Without a terminal, Expo's submit needs the App Store Connect app ID and key in eas.json, and the team ID.
  const cases = [
    [docs.staging.jobs.release.steps.find((s) => s.id === "phone").run, "staging"],
    [stepOf("phone_build").run, "production"],
  ];
  for (const [run, profile] of cases) {
    const fill = run.indexOf(`node scripts/submit-profile.mjs ${profile}`);
    assert.ok(fill >= 0, `${profile} fills in its submit profile`);
    assert.ok(fill > run.indexOf("export EXPO_ASC_API_KEY_PATH"), "after the key file is written");
    assert.ok(fill < run.indexOf("eas-cli build"), "before the build");
    assert.match(run, /export EXPO_APPLE_TEAM_ID/);
  }
});

test("release.yml gives the phone app the release's own version, so a new build is never an old version", () => {
  // Apple refuses a new build on a version it has approved. The fingerprint leaves the version out, so this does not
  // turn an update into a build; the update carries it too, so the version the app shows stays the release's.
  for (const id of ["phone_build", "phone_update"]) {
    assert.equal(stepOf(id).env.APP_VERSION, "${{ inputs.version }}", id);
  }
  // EAS Build evaluates app.config.ts with the profile's env, so the build step writes the version there, once checked.
  const run = stepOf("phone_build").run;
  const check = run.indexOf('[[ "$APP_VERSION" =~ ^[0-9]{1,6}');
  const write = run.indexOf(".build.production.env.APP_VERSION = $v");
  assert.ok(check >= 0 && write > check, "the version is validated before it is written");
  assert.ok(run.indexOf("eas-cli build") > write, "the file is written before the build starts");
  assert.match(run, /jq --arg v "\$APP_VERSION"/);
  // Run for real: the rest of eas.json stays as it was.
  const dir = mkdtempSync(`${tmpdir()}/eas-`);
  const scratch = mkdtempSync(`${tmpdir()}/eas-temp-`);
  try {
    const original = readFileSync(new URL("../apps/mobile/eas.json", import.meta.url), "utf8");
    writeFileSync(`${dir}/eas.json`, original);
    const part = run.slice(check, run.indexOf("npx eas-cli build"));
    const result = spawnSync("bash", ["-c", part], {
      cwd: dir,
      env: { ...process.env, APP_VERSION: "2.3.4", RUNNER_TEMP: scratch },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const after = JSON.parse(readFileSync(`${dir}/eas.json`, "utf8"));
    const before = JSON.parse(original);
    assert.equal(after.build.production.env.APP_VERSION, "2.3.4");
    delete after.build.production.env.APP_VERSION;
    assert.deepEqual(after, before);
    const bad = spawnSync("bash", ["-c", part], {
      cwd: dir,
      env: { ...process.env, APP_VERSION: "1.2", RUNNER_TEMP: scratch },
      encoding: "utf8",
    });
    assert.equal(bad.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("release.yml says exactly what is live when only the phone release failed", () => {
  const { run } = stepOf("summary");
  assert.ok(
    run.includes(
      'REASON="The API and web app are live on v$VERSION, but the phone release failed, so phones stay on the last version."',
    ),
  );
  assert.equal(stepOf("summary").env.VERSION, "${{ inputs.version }}");
  assert.match(run, /echo "deployed=\$DEPLOYED"/);
  assert.match(run, /ROLLED_BACK" = true \]; then DEPLOYED=false/);
  assert.ok(run.indexOf("$LIVE") < run.indexOf("The API and web app are live"));
});
// phone-end

test("release.yml puts the bookmark in the marker only when the migrations were attempted", () => {
  const { run } = stepOf("summary");
  assert.match(run, /\[ "\$MIGRATE" != skipped \]/);
  assert.equal(rel.outputs.bookmark, "${{ steps.summary.outputs.bookmark }}");
  assert.equal(rel.outputs.deployed, "${{ steps.summary.outputs.deployed }}");
});

test("release.yml takes the live check addresses from the deploy output and fails with a fixed sentence when absent", () => {
  assert.match(stepOf("api").run, /worker-url "\$API"/);
  assert.match(stepOf("api").run, /The production API address was not printed by the deploy/);
  assert.match(stepOf("live").run, /live-check\.mjs/);
  assert.equal(stepOf("live").env.API_URL, "${{ steps.api.outputs.url }}");
  assert.match(stepOf("live").run, /\$API_URL\/health/);
});

test("release.yml posts its marker on the input sha, from a job with no install", () => {
  const { marker } = release.jobs;
  assert.ok([marker.needs].flat().includes("release"));
  const build = marker.steps.find((s) => /production-marker\.mjs/.test(s.run ?? ""));
  const post = marker.steps.find((s) => /gh api/.test(s.run ?? ""));
  assert.ok(build && post && build !== post);
  assert.equal(build.env?.GH_TOKEN, undefined);
  assert.ok(post.env?.GH_TOKEN);
  assert.equal(post.env.SHA, "${{ inputs.sha }}");
  assert.match(post.run, /commits\/\$SHA\/comments/);
  assert.doesNotMatch(post.run, /GITHUB_SHA/);
  for (const field of [
    "rolledBack",
    "deployed",
    "bookmark",
    "bookmarkAt",
    "version",
    "kind",
    "fingerprint",
    "reason",
  ]) {
    assert.match(build.run, new RegExp(field), field);
  }
  for (const step of marker.steps) {
    assert.doesNotMatch(step.run ?? "", /npm (?:ci|install)|wrangler|eas-cli/, step.name);
  }
  assert.equal(marker.steps[0].with["persist-credentials"], false);
  assert.equal(marker.steps[0].with["sparse-checkout"], "scripts");
});

test("release.yml summary reasons cover every step that can stop the run", () => {
  const summary = stepOf("summary");
  const names = JSON.stringify(summary.env);
  for (const id of [
    "validate",
    "checkout",
    "ancestor",
    "node",
    "install",
    "check",
    "decide", // phone
    "db",
    "restore",
    "migrate",
    "api",
    "phone_update", // phone
    "phone_build", // phone
    "live",
    "rollback",
  ]) {
    assert.match(names, new RegExp(`steps\\.${id}\\.outcome`), id);
  }
  const { run } = summary;
  assert.ok(run.indexOf("$VALIDATE") < run.indexOf("$CHECKOUT"));
  assert.ok(run.indexOf("$RESTORE") < run.indexOf("$MIGRATE"));
  assert.ok(run.indexOf("$LIVE") < run.indexOf("$PHONE_FAILED")); // phone
});

test("no workflow hides a failing command inside an output echo", () => {
  for (const file of readdirSync(new URL("../.github/workflows/", import.meta.url))) {
    const text = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
    for (const line of text.split("\n").filter((l) => /GITHUB_OUTPUT/.test(l))) {
      assert.doesNotMatch(line, /echo "[^"]*\$\(/, `${file}: ${line.trim()}`);
    }
  }
});

const restore = docs["restore-database"];
const res = restore.jobs.restore;
const resRuns = () => [...steps(restore)].map((s) => s.run ?? "");

test("restore-database.yml starts by hand only, with required bookmark and sha, and the marker job alone writes", () => {
  assert.deepEqual(Object.keys(restore.on), ["workflow_dispatch"]);
  const { inputs } = restore.on.workflow_dispatch;
  assert.deepEqual(Object.keys(inputs).sort(), ["bookmark", "sha"]);
  assert.equal(inputs.bookmark.required, true);
  assert.equal(inputs.sha.required, true);
  assert.deepEqual(restore.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(restore.jobs).sort(), ["marker", "restore"]);
  assert.equal(res.permissions.contents, "read");
  assert.equal(restore.jobs.marker.permissions.contents, "write");
  assert.equal(restore.jobs.marker.if, "always()");
  assert.deepEqual(restore.concurrency, { group: "production", "cancel-in-progress": false });
});

test("restore-database.yml validates bookmark and sha in its very first step, through env", () => {
  const first = res.steps[0];
  assert.equal(first.id, "validate");
  assert.equal(first.env.BOOKMARK, "${{ inputs.bookmark }}");
  assert.equal(first.env.SHA, "${{ inputs.sha }}");
  assert.match(first.run, /\^\[A-Za-z0-9-\]\{1,128\}\$/);
  assert.match(first.run, /\^\[0-9a-f\]\{40\}\$/);
  for (const step of steps(restore)) {
    assert.doesNotMatch(step.run ?? "", /\$\{\{\s*inputs\./, "inputs reach run scripts through env only");
  }
});

test("restore-database.yml checks out the input sha, refuses a commit off main, then installs", () => {
  const at = (id) => res.steps.findIndex((s) => s.id === id);
  const checkout = res.steps[at("checkout")];
  assert.equal(checkout.with.ref, "${{ inputs.sha }}");
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(checkout.with["persist-credentials"], false);
  assert.match(res.steps[at("ancestor")].run, /git merge-base --is-ancestor "\$SHA" origin\/main/);
  assert.equal(res.steps[at("ancestor")].env.SHA, "${{ inputs.sha }}");
  assert.ok(at("validate") < at("checkout") && at("checkout") < at("ancestor") && at("ancestor") < at("install"));
  assert.ok(at("install") < at("restore"));
});

test("restore-database.yml runs one wrangler command, a time-travel restore of the production database", () => {
  const run = resRuns().join("\n");
  const wrangler = run.split("\n").filter((l) => /wrangler/.test(l) && !/^\s*#/.test(l));
  assert.equal(wrangler.length, 1, wrangler.join("\n"));
  assert.match(
    wrangler[0],
    /^\s*RESULT=\$\(npx wrangler d1 time-travel restore "\$DB" --bookmark "\$BOOKMARK" --json\) \|\| \{/,
  );
  assert.match(run, /DB=\$\(node scripts\/names\.mjs worker "[a-z0-9{}-]+" production\)/);
  assert.match(run, /release-facts\.mjs restored-bookmark "\$BOOKMARK"/);
  assert.doesNotMatch(run, /echo[^\n]*\$RESULT/);
  assert.equal(res.steps.find((s) => s.id === "restore").env.BOOKMARK, "${{ inputs.bookmark }}");
  assert.doesNotMatch(run, /d1 (?!time-travel restore)/);
  assert.doesNotMatch(run, /wrangler (?:deploy|rollback|secret|r2|d1 execute|d1 migrations|d1 create|d1 delete)/);
  assert.doesNotMatch(run, /staging|--config|eas-cli|--force/);
});

test("restore-database.yml deploys nothing and has no web, phone or secret step beyond the Cloudflare token", () => {
  const all = JSON.stringify(restore);
  assert.doesNotMatch(all, /wrangler deploy|npm run build|\beas\b|EXPO_TOKEN|APP_STORE|RESEND|BETTER_AUTH/);
  for (const step of steps(restore)) {
    for (const key of Object.keys(step.env ?? {})) {
      if (/secrets\./.test(step.env[key])) assert.equal(key, "CLOUDFLARE_API_TOKEN");
    }
  }
  assert.doesNotMatch(text["restore-database"], /# web/);
});

test("restore-database.yml reasons are fixed sentences covering every step, and cancellation", () => {
  const summary = res.steps.find((s) => s.id === "summary");
  const names = JSON.stringify(summary.env);
  for (const id of ["validate", "checkout", "ancestor", "node", "install", "restore"]) {
    assert.match(names, new RegExp(`steps\\.${id}\\.outcome`), id);
  }
  assert.match(summary.run, /CANCELLED:-\}" = true/);
  assert.ok(summary.run.indexOf("$VALIDATE") < summary.run.indexOf("$CHECKOUT"));
  assert.ok(summary.run.indexOf("$INSTALL") < summary.run.indexOf("$RESTORE"));
  assert.doesNotMatch(summary.run, /\$\(/);
});

test("restore-database.yml posts a restore marker with deployed false on the input sha, from a job with no install", () => {
  const { marker } = restore.jobs;
  assert.ok([marker.needs].flat().includes("restore"));
  const build = marker.steps.find((s) => /production-marker\.mjs/.test(s.run ?? ""));
  const post = marker.steps.find((s) => /gh api/.test(s.run ?? ""));
  assert.ok(build && post && build !== post);
  assert.equal(build.env?.GH_TOKEN, undefined);
  assert.ok(post.env?.GH_TOKEN);
  assert.equal(post.env.SHA, "${{ inputs.sha }}");
  assert.match(post.run, /commits\/\$SHA\/comments/);
  assert.doesNotMatch(post.run, /GITHUB_SHA/);
  assert.match(build.run, /step: "restore"/);
  assert.match(build.run, /deployed: false/);
  assert.match(build.run, /^\s*MARKER=\$\(node scripts\/production-marker\.mjs "\$RESULT"\)$/m);
  assert.match(build.run, /echo "marker=\$MARKER" >> "\$GITHUB_OUTPUT"/);
  for (const field of ["bookmark", "reason"]) assert.match(build.run, new RegExp(field), field);
  for (const step of marker.steps) {
    assert.doesNotMatch(step.run ?? "", /npm (?:ci|install)|wrangler|eas-cli/, step.name);
  }
  assert.equal(marker.steps[0].with["persist-credentials"], false);
  assert.equal(marker.steps[0].with["sparse-checkout"], "scripts");
});

test("restore-database.yml finds the database name without the token, and bounds the restore step", () => {
  const db = res.steps.find((s) => s.id === "db");
  assert.equal(db.env, undefined);
  assert.match(db.run, /names\.mjs worker "[a-z0-9{}-]+" production/);
  const step = res.steps.find((s) => s.id === "restore");
  assert.equal(step.env.DB, "${{ steps.db.outputs.name }}");
  assert.equal(step["timeout-minutes"], 10);
  for (const other of res.steps.filter((s) => s !== step)) {
    assert.equal(other.env?.CLOUDFLARE_API_TOKEN, undefined, other.name);
  }
});

test("restore-database.yml notes a cancellation just before the summary, and the jobs have timeouts", () => {
  const at = res.steps.findIndex((s) => s.id === "summary");
  assert.equal(res.steps[at - 1].if, "cancelled()");
  assert.match(res.steps[at - 1].run, /CANCELLED=true/);
  assert.equal(res.steps[at].if, "always()");
  assert.equal(res["timeout-minutes"], 20);
  assert.equal(restore.jobs.marker["timeout-minutes"], 10);
});

// phone-start
test("both eas update steps get the API address from the deploy step's output, through env", () => {
  for (const [n, id] of [
    ["staging", "phone"],
    ["release", "phone_update"],
  ]) {
    const job = Object.values(docs[n].jobs).find((j) => (j.steps ?? []).some((s) => s.id === id));
    const step = job.steps.find((s) => s.id === id);
    assert.match(step.run, /eas-cli update/, `${n}.yml ${id}`);
    assert.equal(step.env.EXPO_PUBLIC_API_URL, "${{ steps.api.outputs.url }}", `${n}.yml ${id}`);
    const api = job.steps.find((s) => s.id === "api");
    assert.match(api.run, /release-facts\.mjs worker-url/, `${n}.yml api step prints its address`);
    assert.match(api.run, /echo "url=\$URL" >> "\$GITHUB_OUTPUT"/, `${n}.yml api step sets the url output`);
    assert.ok(job.steps.indexOf(api) < job.steps.indexOf(step), `${n}.yml api deploys before the update`);
  }
});

test("staging.yml's api step warns instead of failing when the deploy prints no address", () => {
  const api = docs.staging.jobs.release.steps.find((s) => s.id === "api");
  assert.doesNotMatch(api.run, /exit 1[^\n]*\n[^\n]*url=/, "no exit 1 right before the url output");
  assert.doesNotMatch(api.run, /address was not printed[^\n]*exit 1/);
  assert.match(api.run, /::warning::The staging API address was not printed/);
  assert.match(api.run, /echo "url=\$URL" >> "\$GITHUB_OUTPUT"/);
});
// phone-end

test("setup-production.yml passes the database id and addresses to the marker job through outputs and env", () => {
  const { setup, marker } = docs["setup-production"].jobs;
  assert.equal(setup.outputs.database_id, "${{ steps.database.outputs.database_id }}");
  assert.equal(setup.outputs.api_url, "${{ steps.api.outputs.url }}");
  assert.equal(setup.outputs.web_url, "${{ steps.web.outputs.url }}");
  const build = marker.steps.find((s) => /production-marker\.mjs/.test(s.run ?? ""));
  assert.equal(build.env.DATABASE_ID, "${{ needs.setup.outputs.database_id }}");
  assert.equal(build.env.API_URL, "${{ needs.setup.outputs.api_url }}");
  assert.equal(build.env.WEB_URL, "${{ needs.setup.outputs.web_url }}");
  for (const field of ["databaseId", "apiUrl", "webUrl"]) assert.match(build.run, new RegExp(field), field);
  // A missing address on the deploying run is not a failure.
  const api = docs["setup-production"].jobs.setup.steps.find((s) => s.id === "api");
  assert.match(api.run, /worker-url "\$API"/);
  assert.doesNotMatch(api.run.split("worker-url")[1], /exit 1/);
  for (const step of steps(docs["setup-production"])) {
    assert.doesNotMatch(step.run ?? "", /\$\{\{/, "no expression inside run:");
  }
});

test("release.yml passes the addresses to the marker job through outputs and env, on failure too", () => {
  const { release: rel, marker } = release.jobs;
  assert.equal(rel.outputs.api_url, "${{ steps.summary.outputs.api_url }}");
  assert.equal(rel.outputs.web_url, "${{ steps.summary.outputs.web_url }}");
  assert.equal(stepOf("summary").if, "always()");
  assert.equal(stepOf("summary").env.API_URL, "${{ steps.api.outputs.url }}");
  assert.equal(stepOf("summary").env.WEB_URL, "${{ steps.web.outputs.url }}");
  assert.match(stepOf("summary").run, /echo "api_url=\$API_URL"/);
  const build = marker.steps.find((s) => /production-marker\.mjs/.test(s.run ?? ""));
  assert.equal(build.env.API_URL, "${{ needs.release.outputs.api_url }}");
  assert.equal(build.env.WEB_URL, "${{ needs.release.outputs.web_url }}");
  for (const field of ["apiUrl", "webUrl"]) assert.match(build.run, new RegExp(field), field);
  assert.doesNotMatch(build.run, /\$\{\{/);
});

test("setup-production.yml: the database id has its own output step and created is written once, last", () => {
  const { setup } = docs["setup-production"].jobs;
  const ids = setup.steps.map((s) => s.id);
  const resources = setup.steps.find((s) => s.id === "resources");
  const database = setup.steps.find((s) => s.id === "database");
  assert.ok(ids.indexOf("database") === ids.indexOf("resources") + 1, "right after the database and bucket step");
  assert.match(database.if, /always\(\)/, "still runs when the bucket step failed");
  assert.match(database.run, /echo "database_id=\$ID" >> "\$GITHUB_OUTPUT"/);
  assert.equal((database.run.match(/>> "\$GITHUB_OUTPUT"/g) ?? []).length, 1);
  const lines = resources.run.trimEnd().split("\n");
  assert.equal(lines.at(-1), 'echo "created=$CREATED" >> "$GITHUB_OUTPUT"', "created is the last line");
  const api = setup.steps.find((s) => s.id === "api");
  assert.equal(api.env.DATABASE_ID, "${{ steps.database.outputs.database_id }}");
  assert.doesNotMatch(api.run, /d1 list/);
});

// phone-start
const store = docs["store-review"];
const storeSteps = [...steps(store)];
// The factory fills this in; a long owner or name must not make the formatter fail in the rendered repository.
// biome-ignore format: a long name must stay on one line
const bundleId = "{{bundleId}}";
const storeStep = (id) => store.jobs.review.steps.find((s) => s.id === id);

test("store-review.yml starts by hand only, shares the production group and never cancels a run", () => {
  assert.deepEqual(Object.keys(store.on), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(store.on.workflow_dispatch.inputs).sort(), [
    "action",
    "after",
    "api_url",
    "sha",
    "version",
  ]);
  assert.deepEqual(store.on.workflow_dispatch.inputs.action.options, ["submit", "check"]);
  assert.deepEqual(store.concurrency, { group: "production", "cancel-in-progress": false });
  assert.equal(store.jobs.review.permissions.contents, "read");
  assert.equal(store.jobs.marker.permissions.contents, "write");
  assert.equal(store.jobs.marker.if, "always()");
  assert.ok([store.jobs.marker.needs].flat().includes("review"));
});

test("store-review.yml checks every input first, through env, and the commit against main", () => {
  const first = store.jobs.review.steps[0];
  assert.equal(first.id, "validate");
  for (const name of ["ACTION", "SHA", "API_URL", "AFTER", "VERSION"]) assert.ok(first.env[name], name);
  assert.match(first.run, /\^\[0-9a-f\]\{40\}\$/);
  assert.match(first.run, /\^https:\/\/\[a-z0-9\.-\]\{1,200\}\$/);
  for (const step of storeSteps) assert.doesNotMatch(step.run ?? "", /\$\{\{\s*inputs\./, step.name);
  assert.match(storeStep("ancestor").run, /merge-base --is-ancestor "\$SHA" origin\/main/);
  assert.equal(storeStep("checkout").with.ref, "${{ inputs.sha }}");
  assert.equal(storeStep("checkout").with["persist-credentials"], false);
});

test("store-review.yml masks the reviewer code and each contact field before using them", () => {
  const push = storeStep("push").run;
  const code = push.indexOf("CODE=$(printf");
  const maskCode = push.indexOf("printf '::add-mask::%s\\n' \"$CODE\"");
  assert.ok(code >= 0 && maskCode > code, "the code is masked right after it is made");
  for (const use of ['REVIEW_CODE="$CODE"', 'printf %s "$CODE"']) {
    assert.ok(push.indexOf(use) > maskCode, `${use} comes after the mask`);
  }
  const loop = push.indexOf("for FIELD in firstName lastName phone email");
  const contactMask = push.indexOf("::add-mask::", loop);
  assert.ok(loop >= 0 && contactMask > loop);
  for (const use of ["store-submit.mjs listing", "wrangler secret put SUPPORT_EMAIL", "EMAIL=$("]) {
    assert.ok(push.indexOf(use) > contactMask, `${use} comes after the contact masks`);
  }
});

test("store-review.yml removes the temporary listing and the key in the step that made them", () => {
  const push = storeStep("push").run;
  assert.match(push, /trap '[^']*rm -f "\$TEMP"[^']*' EXIT/);
  assert.match(push, /trap '[^']*cp "\$ORIGINAL" "\$CONFIG"[^']*' EXIT/);
  assert.match(push, /rm -f [^']*"\$ASC_FILE"/);
  assert.match(push, /\$RUNNER_TEMP\/store\.config\.temp\.json/);
  assert.match(push, /eas-cli metadata:push --profile production/);
  assert.equal(storeStep("push").env.APP_VARIANT, "production");
  assert.match(push, /metadata:push --profile production --non-interactive/);
  // The listing is pinned to the chosen build's version.
  assert.equal(storeStep("push").env.VERSION, "${{ steps.build.outputs.version }}");
  for (const id of ["build", "version", "send", "state"]) {
    assert.match(storeStep(id).run, /trap 'rm -f "\$ASC_KEY_FILE"' EXIT/, id);
  }
});

test("store-review.yml never echoes a secret or a value derived from one", () => {
  for (const step of storeSteps) {
    // Only what an echo prints counts; a variable inside an [ -n ... ] test before it is not printed.
    for (const [, printed] of (step.run ?? "").matchAll(/\becho\s+("[^"]*"|\S+)/g)) {
      assert.doesNotMatch(
        printed,
        /\$\{?(CODE|EMAIL|VALUE|APP_REVIEW_CONTACT|APP_STORE_CONNECT_KEY|EXPO_TOKEN|CLOUDFLARE_API_TOKEN|REVIEW_CODE)\b/,
        `${step.name}: ${printed}`,
      );
    }
  }
  // The reviewer code is only ever piped into Wrangler, never an argument.
  assert.match(
    storeStep("push").run,
    /printf %s "\$CODE" \| npx wrangler secret put REVIEW_SIGN_IN_CODE --name "\$API"/,
  );
});

test("store-review.yml scopes secrets to the steps that use them", () => {
  const holders = (name) =>
    storeSteps.filter((s) => JSON.stringify(s.env ?? {}).includes(`secrets.${name}`)).map((s) => s.id ?? s.name);
  assert.deepEqual(holders("APP_REVIEW_CONTACT"), ["keys", "push"]);
  assert.deepEqual(holders("EXPO_TOKEN"), ["keys", "push"]);
  assert.doesNotMatch(JSON.stringify(storeStep("summary").env), /secrets\./);
  for (const step of store.jobs.marker.steps) assert.doesNotMatch(JSON.stringify(step.env ?? {}), /secrets\./);
});

test("store-review.yml removes the reviewer code when the review ends or the send fails, and tolerates a missing one", () => {
  const cleanup = storeStep("cleanup");
  assert.match(cleanup.if, /^always\(\)/);
  assert.match(cleanup.if, /steps\.push\.outputs\.code_set == 'true'/);
  assert.match(cleanup.if, /steps\.send\.outcome != 'success'/);
  // When the submit PATCH got no answer, Apple may be reviewing, so the code stays and the summary says so.
  assert.equal(cleanup.env.SUBMIT_SENT, "${{ steps.send.outputs.submit_sent }}");
  assert.match(cleanup.run, /\[ "\$SUBMIT_SENT" = true \] \|\| \[ "\$SEND_OUTCOME" = cancelled \]/);
  // A cancelled or timed-out send may have the PATCH in flight, and always() still runs the cleanup then.
  assert.equal(cleanup.env.SEND_OUTCOME, "${{ steps.send.outcome }}");
  assert.match(cleanup.if, /^always\(\)/);
  assert.ok(cleanup.run.indexOf('"$SUBMIT_SENT" = true') < cleanup.run.indexOf("store-submit.mjs state"));
  assert.match(cleanup.run, /echo "kept=true" >> "\$GITHUB_OUTPUT"/);
  const summary = storeStep("summary");
  assert.equal(summary.env.CODE_KEPT, "${{ steps.cleanup.outputs.kept }}");
  assert.match(summary.run, /\[ "\$CODE_KEPT" = true \].*The reviewer code is still set on the production Worker\./);
  assert.match(cleanup.run, /wrangler secret delete REVIEW_SIGN_IN_CODE --name "\$API"/);
  assert.match(cleanup.run, /not found/);
  // After a failed send the version's own state decides; in review or unreadable keeps the code.
  assert.match(cleanup.run, /store-submit\.mjs state/);
  assert.ok(cleanup.run.indexOf("store-submit.mjs state") < cleanup.run.indexOf("wrangler secret delete"));
  // A send that never reached Apple's review deletes the code even though the version reads as in review.
  assert.match(cleanup.run, /store-submit\.mjs unsent/);
  assert.match(cleanup.run, /\[ "\$UNSENT" != true \] && \{ \[ -z "\$STATE" \] \|\| \[ "\$STATE" = in_review \]; \}/);
  assert.ok(cleanup.run.indexOf("store-submit.mjs unsent") < cleanup.run.indexOf("wrangler secret delete"));
  assert.equal(cleanup.env.VERSION, "${{ steps.build.outputs.version }}");
  const state = storeStep("state").run;
  assert.match(state, /\[ "\$STATE" != in_review \]/);
  assert.match(state, /wrangler secret delete REVIEW_SIGN_IN_CODE/);
  assert.match(state, /not found/);
  // The state is written only after the delete worked.
  assert.ok(state.indexOf("wrangler secret delete") < state.indexOf('echo "state=$STATE"'));
  assert.match(storeStep("push").run, /echo "code_set=true"[\s\S]*wrangler secret put REVIEW_SIGN_IN_CODE/);
});

test("store-review.yml names the production Worker and the bundle id the way the factory fills them", () => {
  for (const step of storeSteps.filter((s) => /wrangler/.test(s.run ?? ""))) {
    assert.match(step.run, /node scripts\/names\.mjs worker "[a-z0-9{}-]+" api-production/, step.name);
  }
  assert.equal(storeStep("build").env.BUNDLE_ID, bundleId);
  assert.equal(storeStep("state").env.BUNDLE_ID, bundleId);
});

test("store-review.yml stops with waiting_for_build and a fixed reason for each failing step", () => {
  const run = storeStep("summary").run;
  assert.match(run, /STATE=waiting_for_build/);
  assert.match(run, /STATE=submitted/);
  for (const env of ["LISTING", "BUILD", "VERSION_STEP", "PUSH", "SEND", "STATE_STEP", "KEYS", "VALIDATE"]) {
    assert.match(run, new RegExp(`\\$${env}" != success`), env);
  }
  assert.match(run, /CANCELLED:-/);
  assert.match(store.jobs.review.steps.find((s) => s.if === "cancelled()").run, /CANCELLED=true/);
});

test("store-review.yml posts a store marker on the input sha, from a job with no install", () => {
  const { marker } = store.jobs;
  const build = marker.steps.find((s) => /production-marker\.mjs/.test(s.run ?? ""));
  const post = marker.steps.find((s) => /gh api/.test(s.run ?? ""));
  assert.ok(build && post && build !== post);
  assert.equal(build.env?.GH_TOKEN, undefined);
  assert.ok(post.env?.GH_TOKEN);
  assert.equal(post.env.SHA, "${{ inputs.sha }}");
  assert.match(post.run, /commits\/\$SHA\/comments/);
  assert.match(build.run, /step: "store"/);
  for (const field of ["state", "version", "appId", "reason"]) assert.match(build.run, new RegExp(field), field);
  assert.match(build.run, /^\s*MARKER=\$\(node scripts\/production-marker\.mjs "\$RESULT"\)$/m);
  for (const step of marker.steps)
    assert.doesNotMatch(step.run ?? "", /npm (?:ci|install)|wrangler|eas-cli/, step.name);
  assert.equal(marker.steps[0].with["sparse-checkout"], "scripts");
  assert.equal(marker.steps[0].with["persist-credentials"], false);
});

test("store-review.yml refuses a contact field with more than one line, before masking it", () => {
  const push = storeStep("push").run;
  const loop = push.slice(push.indexOf("for FIELD in"), push.indexOf("EMAIL=$("));
  assert.match(loop, /\*\$'\\n'\*/);
  assert.ok(loop.indexOf("$'\\n'") < loop.indexOf("::add-mask::"), "the check comes before the mask");
  const run = (contact) =>
    spawnSync("bash", ["-c", loop], { env: { ...process.env, APP_REVIEW_CONTACT: contact }, encoding: "utf8" });
  const good = { firstName: "A", lastName: "B", phone: "+10000000", email: "a@b.test" };
  assert.equal(run(JSON.stringify(good)).status, 0);
  const bad = run(JSON.stringify({ ...good, lastName: "B\nsecond line" }));
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /more than one line/);
  assert.doesNotMatch(bad.stdout, /second line/);
});

test("store-review.yml reports the review state even when the reviewer code could not be removed", () => {
  const state = storeStep("state");
  assert.doesNotMatch(state.run, /could not be removed\."; exit 1/);
  assert.match(state.run, /echo "code_left=\$CODE_LEFT" >> "\$GITHUB_OUTPUT"/);
  const summary = storeStep("summary");
  assert.equal(summary.env.CODE_LEFT, "${{ steps.state.outputs.code_left }}");
  const out = (env) => {
    const dir = mkdtempSync(`${tmpdir()}/store-summary-`);
    const file = `${dir}/output`;
    try {
      spawnSync("bash", ["-c", summary.run], {
        env: {
          ...process.env,
          ACTION: "check",
          VALIDATE: "success",
          CHECKOUT: "success",
          ANCESTOR: "success",
          NODE: "success",
          INSTALL: "success",
          KEYS: "success",
          STATE_STEP: "success",
          CHECK_STATE: "approved",
          CHECK_APP_ID: "42",
          INPUT_VERSION: "1.2.3",
          CLEANUP: "skipped",
          GITHUB_OUTPUT: file,
          ...env,
        },
      });
      return readFileSync(file, "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const left = out({ CODE_LEFT: "true" });
  assert.match(left, /^ok=true$/m);
  assert.match(left, /^state=approved$/m);
  assert.match(left, /^reason=The reviewer code could not be removed\.$/m);
  const clean = out({ CODE_LEFT: "false" });
  assert.match(clean, /^ok=true$/m);
  assert.match(clean, /^reason=$/m);
  // A failed submit run is still a failure.
  const failed = out({ ACTION: "submit", LISTING: "failure" });
  assert.match(failed, /^ok=false$/m);
});
// phone-end

test("every phone build that is sent to Apple gets a new build number", () => {
  // Apple refuses an upload whose version and build number it already has.
  const eas = JSON.parse(readFileSync(new URL("../apps/mobile/eas.json", import.meta.url), "utf8"));
  assert.equal(eas.cli.appVersionSource, "remote");
  for (const profile of ["staging", "production"]) assert.equal(eas.build[profile].autoIncrement, true, profile);
});

test("a phone build first brings Apple's permissions and signing up to date, and builds even if that fails", () => {
  for (const [file, profile] of [
    ["staging.yml", "staging"],
    ["release.yml", "production"],
  ]) {
    const text = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
    const sync = text.indexOf(`node scripts/ios-signing.mjs ${profile}) ||`);
    const build = text.indexOf(`npx eas-cli build --platform ios --profile ${profile}`);
    assert.ok(sync > 0, file);
    assert.ok(build > sync, file);
    assert.match(text.slice(sync, build), /::warning::/);
  }
});
