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
  launcher.stdout.on("data", (chunk) => { output += chunk; });
  launcher.stderr.on("data", (chunk) => { output += chunk; });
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

  console.log("Local mode smoke test passed: scripts parse, login refuses unknown agents, dashboard and worker start.");
  launcher.removeAllListeners("exit");
  launcher.kill("SIGTERM");
  rmSync(dataDir, { recursive: true, force: true });
} catch (error) {
  fail(String(error?.stack ?? error));
}
