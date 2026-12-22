import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  answerFor,
  configBundleId,
  enableAppleSignIn,
  runWithAnswers,
  teamIdOf,
  usesAppleSignIn,
} from "./ios-signing.mjs";

test("only the four questions about making or reusing signing files are answered, and only with yes", () => {
  const ask = (q) => `\u001b[36m?\u001b[39m \u001b[1m${q}\u001b[22m \u001b[90m›\u001b[39m (Y/n)`;
  assert.equal(answerFor(`log\n${ask("Generate a new Apple Distribution Certificate?")}`), "y");
  assert.equal(answerFor(ask("Generate a new Apple Provisioning Profile?")), "y");
  assert.equal(answerFor(ask("Reuse this distribution certificate?\n  Serial number: 1A2B")), "y");
  assert.equal(answerFor(ask("Profile 1A2B \n  Would you like to reuse the original profile?")), "y");
  // Anything else waits for a person: revoking, logging in, push keys.
  assert.equal(answerFor(ask("Do you want to log in to your Apple account?")), null);
  assert.equal(answerFor("? Select certificates to revoke. › - Space to select."), null);
  assert.equal(answerFor(ask("Would you like to set up Push Notifications for your project?")), null);
  // A question already answered is not answered again.
  assert.equal(answerFor("✔ Generate a new Apple Distribution Certificate? … yes\nBuilding"), null);
});

test("the bundle ID is read from the app's config", () => {
  assert.equal(configBundleId('const x = 1;\nconst bundleId = "co.uk.sidequest";\n'), "co.uk.sidequest");
  assert.equal(configBundleId("const bundleId = process.env.X;"), null);
});

test("the Apple team is the bundle ID's seed ID, matched on the exact identifier", async () => {
  const asked = [];
  const api = async (path) => {
    asked.push(path);
    return {
      data: [
        { attributes: { identifier: "co.uk.sidequest.staging", seedId: "WRONG12345" } },
        { attributes: { identifier: "co.uk.sidequest", seedId: "LT44KP8XJX" } },
      ],
    };
  };
  assert.equal(await teamIdOf(api, "co.uk.sidequest"), "LT44KP8XJX");
  assert.match(asked[0], /^\/v1\/bundleIds\?filter\[identifier\]=co\.uk\.sidequest/);
  await assert.rejects(() => teamIdOf(async () => ({ data: [] }), "co.uk.x"), /co\.uk\.x is not registered/);
  await assert.rejects(
    () => teamIdOf(async () => ({ data: [{ attributes: { identifier: "co.uk.x", seedId: "bad id" } }] }), "co.uk.x"),
    /team/,
  );
});

// A stand-in for eas-cli: asks what it is given, one line each, and prints what it was told.
function fake(questions) {
  const dir = mkdtempSync(join(tmpdir(), "signing-"));
  const path = join(dir, "fake.mjs");
  writeFileSync(
    path,
    `import { createInterface } from "node:readline";
const questions = ${JSON.stringify(questions)};
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
for (const q of questions) {
  process.stdout.write("? " + q + " › (Y/n)");
  const { value } = await lines.next();
  console.log("\\nanswer:" + value.trim());
}
console.log("done");
process.exit(0);
`,
  );
  return { path, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a run answers the known questions through a terminal and finishes", async () => {
  const { path, clean } = fake([
    "Generate a new Apple Distribution Certificate?",
    "Generate a new Apple Provisioning Profile?",
  ]);
  try {
    const result = await runWithAnswers({ command: `node ${path}`, quietMs: 300, stuckMs: 5000 });
    assert.equal(result.code, 0);
    assert.equal((result.output.match(/answer:y/g) ?? []).length, 2);
    assert.match(result.output, /done/);
  } finally {
    clean();
  }
});

test("a question it does not know stops the run with that question, unanswered", async () => {
  const { path, clean } = fake(["Select certificates to revoke."]);
  try {
    const result = await runWithAnswers({ command: `node ${path}`, quietMs: 300, stuckMs: 1500 });
    assert.notEqual(result.code, 0);
    assert.match(result.stuck, /Select certificates to revoke\./);
    assert.doesNotMatch(result.output, /answer:/);
  } finally {
    clean();
  }
});

test("Sign in with Apple is needed only when the app's config turns it on", () => {
  assert.equal(usesAppleSignIn("  ios: { bundleIdentifier: appId, usesAppleSignIn: true },"), true);
  assert.equal(usesAppleSignIn("  ios: { bundleIdentifier: appId, usesAppleSignIn: false },"), false);
  assert.equal(usesAppleSignIn("  // usesAppleSignIn: true\n  ios: { bundleIdentifier: appId },"), false);
});

// Apple's answers for one bundle ID and a longer one the filter also matches.
function appleWith(capabilities) {
  const calls = [];
  const api = async (path, init = {}) => {
    calls.push({ path, ...init });
    if (path.startsWith("/v1/bundleIds?")) {
      return {
        data: [
          { id: "LONG", attributes: { identifier: "co.example.app.staging" } },
          { id: "B1", attributes: { identifier: "co.example.app" } },
        ],
      };
    }
    if (path.startsWith("/v1/bundleIds/B1/bundleIdCapabilities")) {
      return { data: capabilities.map((capabilityType) => ({ attributes: { capabilityType } })) };
    }
    return { data: {} };
  };
  return { api, calls };
}

test("Sign in with Apple is turned on with the setting name Apple accepts, for the exact bundle ID", async () => {
  const { api, calls } = appleWith(["PUSH_NOTIFICATIONS"]);
  assert.equal(await enableAppleSignIn(api, "co.example.app"), true);
  const sent = calls.filter((c) => c.method === "POST");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, "/v1/bundleIdCapabilities");
  assert.deepEqual(sent[0].body.data, {
    type: "bundleIdCapabilities",
    attributes: {
      capabilityType: "APPLE_ID_AUTH",
      settings: [{ key: "APPLE_ID_AUTH_APP_CONSENT", options: [{ key: "PRIMARY_APP_CONSENT" }] }],
    },
    relationships: { bundleId: { data: { type: "bundleIds", id: "B1" } } },
  });
});

test("Sign in with Apple is left alone when it is already on", async () => {
  const { api, calls } = appleWith(["APPLE_ID_AUTH"]);
  assert.equal(await enableAppleSignIn(api, "co.example.app"), false);
  assert.ok(calls.every((c) => c.method === undefined));
});

test("Sign in with Apple cannot be turned on for a bundle ID Apple does not know", async () => {
  const { api } = appleWith([]);
  await assert.rejects(enableAppleSignIn(api, "co.example.other"), /co\.example\.other is not registered/);
});
