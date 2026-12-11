#!/usr/bin/env node
// CI smoke test for `npm run local`: every script parses, the login command runs, and the launcher serves the
// dashboard and starts its worker. Unit tests import modules directly and never run the launcher itself.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scripts = join(root, "scripts");

for (const name of readdirSync(scripts).filter((file) => file.endsWith(".mjs"))) {
  const check = spawnSync(process.execPath, ["--check", join(scripts, name)], { encoding: "utf8" });

  if (check.status !== 0) {
    console.error(`scripts/${name} does not parse:\n${check.stderr}`);
    process.exit(1);
  }
}

const dataDir = mkdtempSync(join(tmpdir(), "factory-smoke-"));
const port = "3199";
const env = { ...process.env, FACTORY_DATA_DIR: dataDir, PORT: port };
let output = "";
let launcher;

function fail(message) {
  console.error(`${message}\n--- launcher output ---\n${output.slice(-4000)}`);
  launcher?.kill("SIGTERM");
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(1);
}

// Waits for the launcher to exit, so the next one can use the same port.
async function stopLauncher() {
  const exited = new Promise((done) => launcher.once("exit", done));
  launcher.kill("SIGTERM");
  await exited;
}

try {
  // An unknown agent must be refused by the login command, not start the server.
  const login = spawnSync(process.execPath, [join(scripts, "local.mjs"), "login", "copilot"], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });

  if (login.status !== 1 || !/not "copilot"/.test(login.stderr)) {
    output = `${login.stdout}\n${login.stderr}`;
    fail("`npm run local -- login copilot` should refuse the agent and exit 1.");
  }

  launcher = spawn(process.execPath, [join(scripts, "local.mjs")], { cwd: root, env });
  launcher.stdout.on("data", (chunk) => {
    output += chunk;
  });
  launcher.stderr.on("data", (chunk) => {
    output += chunk;
  });
  launcher.on("exit", (code) => {
    if (code !== null && code !== 0) {
      fail(`The launcher exited with code ${code}.`);
    }
  });

  let served = false;

  for (let attempt = 0; attempt < 120 && !served; attempt++) {
    await sleep(1_000);

    try {
      served = (await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual" })).status === 200;
    } catch {
      // Not listening yet.
    }
  }

  if (!served) {
    fail("The dashboard did not answer 200 within two minutes.");
  }

  for (let attempt = 0; attempt < 30 && !output.includes("[worker] Registered this machine"); attempt++) {
    await sleep(500);
  }

  if (!output.includes("[worker] Registered this machine")) {
    fail("The worker did not register itself.");
  }

  if (/\[worker\] stopped:/.test(output)) {
    fail("The worker stopped with an error.");
  }

  launcher.removeAllListeners("exit");
  await stopLauncher();

  // With --sign-in, incomplete settings are refused before anything starts.
  const incomplete = spawnSync(process.execPath, [join(scripts, "local.mjs"), "--sign-in"], {
    cwd: root,
    env: { ...env, FACTORY_PUBLIC_ORIGIN: "https://factory.example.test" },
    encoding: "utf8",
    timeout: 30_000,
  });

  if (incomplete.status !== 1 || !/--sign-in needs/.test(incomplete.stderr)) {
    output = `${incomplete.stdout}\n${incomplete.stderr}`;
    fail("`--sign-in` without an identity provider should explain what is missing and exit 1.");
  }

  // With complete settings a request from this machine needs a session, and the worker still starts.
  output = "";
  launcher = spawn(process.execPath, [join(scripts, "local.mjs"), "--sign-in"], {
    cwd: root,
    env: {
      ...env,
      // A leftover local mode variable must not switch sign-in off.
      FACTORY_LOCAL_MODE: "1",
      FACTORY_PUBLIC_ORIGIN: "https://factory.example.test",
      FACTORY_GITHUB_CLIENT_ID: "smoke",
      FACTORY_GITHUB_CLIENT_SECRET: "smoke",
      FACTORY_GITHUB_ALLOWED_USER_ID: "1",
    },
  });
  launcher.stdout.on("data", (chunk) => {
    output += chunk;
  });
  launcher.stderr.on("data", (chunk) => {
    output += chunk;
  });

  let status = 0;

  for (let attempt = 0; attempt < 120 && !status; attempt++) {
    await sleep(1_000);

    try {
      status = (await fetch(`http://127.0.0.1:${port}/api/v1/jobs`)).status;
    } catch {
      // Not listening yet.
    }
  }

  if (status !== 401) {
    fail(`With --sign-in, the jobs API should answer 401 without a session, not ${status}.`);
  }

  // The worker registered in the first run keeps its credential; it must not fail to reach the server.
  await sleep(3_000);

  if (!output.includes("[worker]") || /\[worker\] stopped:/.test(output)) {
    fail("With --sign-in, the worker did not start cleanly.");
  }

  console.log(
    "Local mode smoke test passed: scripts parse, login refuses unknown agents, dashboard and worker start, " +
      "and --sign-in requires a session.",
  );
  await stopLauncher();
  rmSync(dataDir, { recursive: true, force: true });
} catch (error) {
  fail(String(error?.stack ?? error));
}
