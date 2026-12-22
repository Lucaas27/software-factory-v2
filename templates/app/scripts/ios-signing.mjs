// Makes the phone app's iOS signing files once: the distribution certificate and a provisioning profile for each of
// the staging and production bundle IDs. Expo keeps them and every later build uses them.
//
// A build run without a terminal only uses signing files that exist; it never makes the first ones. Expo's
// `credentials:configure-build` makes them, signed in to Apple with the App Store Connect key, but it asks a few yes/no
// questions as it goes. This runs it in a terminal (util-linux `script`) and answers yes to the four questions about
// making or reusing signing files. Any other question stops the run, unanswered, so nothing is revoked or replaced.
import { spawn } from "node:child_process";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { appStoreToken, makeApi } from "./store-submit.mjs";

const KNOWN = [
  /^Generate a new Apple Distribution Certificate\?/,
  /^Generate a new Apple Provisioning Profile\?/,
  /^Reuse this distribution certificate\?/,
  /Would you like to reuse the original profile\?$/,
];
const WAITING = /\((?:Y\/n|y\/N)\)\s*$/;
const TEAM_ID = /^[A-Z0-9]{10}$/;

// Colours and cursor moves, so the text can be matched. Built from a string: a control character in a regular
// expression literal reads as a mistake.
const ESCAPES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
const plain = (text) => text.replace(ESCAPES, "").replace(/\r/g, "");

/** "y" when the screen ends on one of the known yes/no questions, waiting for an answer; null otherwise. */
export function answerFor(screen) {
  const text = plain(screen);
  if (!WAITING.test(text)) return null;
  const end = text.search(WAITING);
  // The question starts at the last line that begins with "? "; its text can run over several lines.
  const start = Math.max(text.lastIndexOf("\n? ", end) + 1, text.startsWith("? ") ? 0 : -1);
  if (start < 0) return null;
  const question = text
    .slice(start + 2, end)
    .replace(/›\s*$/, "")
    .trim();
  return KNOWN.some((pattern) => pattern.test(question)) ? "y" : null;
}

/** The bundle ID the app's config names, or null. */
export function configBundleId(config) {
  return /^const bundleId = "([A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+)";$/m.exec(config)?.[1] ?? null;
}

/** Whether the app's config turns on Sign in with Apple. */
export function usesAppleSignIn(config) {
  return config.split("\n").some((line) => /^(?!\s*\/\/).*\busesAppleSignIn: true\b/.test(line));
}

async function registeredBundleId(api, bundleId) {
  const answer = await api(`/v1/bundleIds?filter[identifier]=${encodeURIComponent(bundleId)}&limit=200`);
  // The filter also matches longer identifiers that start the same, so only the exact one counts.
  const found = (Array.isArray(answer?.data) ? answer.data : []).find(
    (entry) => entry?.attributes?.identifier === bundleId,
  );
  if (!found) {
    throw new Error(
      `${bundleId} is not registered in the Apple Developer account. Register it under Identifiers first.`,
    );
  }
  return found;
}

/**
 * Turns on Sign in with Apple for a bundle ID; false when it is already on. Expo turns on the other permissions an app
 * needs, but for this one eas-cli 28.5.0 sends a setting name Apple refuses (TIBURON_APP_CONSENT) and the whole run
 * fails. Expo leaves it alone once it is on. Can go when Expo sends APPLE_ID_AUTH_APP_CONSENT.
 */
export async function enableAppleSignIn(api, bundleId) {
  const { id } = await registeredBundleId(api, bundleId);
  const answer = await api(`/v1/bundleIds/${id}/bundleIdCapabilities`);
  const on = (Array.isArray(answer?.data) ? answer.data : []).some(
    (entry) => entry?.attributes?.capabilityType === "APPLE_ID_AUTH",
  );
  if (on) return false;
  await api("/v1/bundleIdCapabilities", {
    method: "POST",
    body: {
      data: {
        type: "bundleIdCapabilities",
        attributes: {
          capabilityType: "APPLE_ID_AUTH",
          settings: [{ key: "APPLE_ID_AUTH_APP_CONSENT", options: [{ key: "PRIMARY_APP_CONSENT" }] }],
        },
        relationships: { bundleId: { data: { type: "bundleIds", id } } },
      },
    },
  });
  return true;
}

/** The Apple team that owns a registered bundle ID: Apple calls it the seed ID. */
export async function teamIdOf(api, bundleId) {
  const found = await registeredBundleId(api, bundleId);
  const team = found.attributes.seedId;
  if (typeof team !== "string" || !TEAM_ID.test(team)) throw new Error("Apple did not give the bundle ID's team.");
  return team;
}

/**
 * Runs `command` in a terminal and answers the known questions. Once the output has been quiet for `quietMs` the screen
 * is read; still quiet after `stuckMs`, the run is stopped and `stuck` holds the end of the screen.
 */
export function runWithAnswers({ command, cwd, env, quietMs = 1500, stuckMs = 120_000, echo = false }) {
  return new Promise((resolve) => {
    const child = spawn("script", ["-qefc", command, "/dev/null"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    let answeredAt = -1;
    let quietTimer;
    let stuckTimer;
    let stuck;

    const settle = () => {
      clearTimeout(quietTimer);
      clearTimeout(stuckTimer);
      quietTimer = setTimeout(() => {
        // The same screen is never answered twice.
        if (answeredAt !== output.length && answerFor(output.slice(-2000)) === "y") {
          answeredAt = output.length;
          child.stdin.write("y\r");
        }
      }, quietMs);
      stuckTimer = setTimeout(() => {
        stuck = plain(output.slice(-600)).trim();
        child.kill("SIGTERM");
      }, stuckMs);
    };

    const take = (chunk) => {
      const text = chunk.toString("utf8");
      output += text;
      if (echo) process.stdout.write(text);
      settle();
    };

    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (error) => {
      clearTimeout(quietTimer);
      clearTimeout(stuckTimer);
      resolve({ code: 1, output, stuck: `Could not start: ${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(quietTimer);
      clearTimeout(stuckTimer);
      child.stdin.destroy();
      resolve({ code: stuck ? 1 : (code ?? 1), output, ...(stuck ? { stuck } : {}) });
    });
    settle();
  });
}

async function main() {
  const profiles = process.argv.slice(2);
  const {
    APP_STORE_CONNECT_KEY: key,
    APP_STORE_CONNECT_KEY_ID: keyId,
    APP_STORE_CONNECT_ISSUER: issuerId,
  } = process.env;
  if (!key || !keyId || !issuerId) {
    throw new Error("The App Store Connect key is missing. Add it in the factory's Settings → Shared by every app.");
  }
  if (!process.env.EXPO_TOKEN) throw new Error("The Expo token is missing.");
  const config = readFileSync("apps/mobile/app.config.ts", "utf8");
  const bundleId = configBundleId(config);
  if (!bundleId) throw new Error("apps/mobile/app.config.ts names no bundle ID.");

  // The secret holds the .p8 file in base64.
  const privateKeyPem = Buffer.from(key, "base64").toString("utf8");
  const api = makeApi(fetch, appStoreToken({ keyId, issuerId, privateKeyPem, now: Date.now() }));
  const team = await teamIdOf(api, bundleId);
  const keyFile = join(process.env.RUNNER_TEMP || tmpdir(), `asc-signing-${process.pid}.p8`);
  writeFileSync(keyFile, privateKeyPem, { mode: 0o600 });

  try {
    const { APP_STORE_CONNECT_KEY: _key, ...rest } = process.env;
    for (const profile of profiles.length ? profiles : ["staging", "production"]) {
      if (!/^[a-z]+$/.test(profile)) throw new Error(`"${profile}" is not a build profile name.`);
      console.log(`\nSetting up iOS signing for the ${profile} build.`);
      if (usesAppleSignIn(config)) {
        const turnedOn = await enableAppleSignIn(api, profile === "staging" ? `${bundleId}.staging` : bundleId);
        console.log(turnedOn ? "Turned on Sign in with Apple." : "Sign in with Apple is already on.");
      }
      const result = await runWithAnswers({
        command: `npx eas-cli credentials:configure-build --platform ios --profile ${profile}`,
        cwd: "apps/mobile",
        env: {
          ...rest,
          APP_VARIANT: profile,
          EXPO_ASC_API_KEY_PATH: keyFile,
          EXPO_ASC_KEY_ID: keyId,
          EXPO_ASC_ISSUER_ID: issuerId,
          EXPO_APPLE_TEAM_ID: team,
          // Only Enterprise (in-house) changes what Expo does, and an App Store app is never that.
          EXPO_APPLE_TEAM_TYPE: "INDIVIDUAL",
        },
        echo: true,
      });
      if (result.stuck) {
        throw new Error(`Expo asked something this script does not answer, so it stopped:\n${result.stuck}`);
      }
      if (result.code !== 0) throw new Error(`Setting up signing for ${profile} failed (exit ${result.code}).`);
    }
  } finally {
    rmSync(keyFile, { force: true });
  }
  console.log("\nThe signing certificate and profiles are set up; staging and release builds use them from now on.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
