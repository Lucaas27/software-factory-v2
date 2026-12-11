#!/usr/bin/env node
// One command to run the factory on this machine: no sign-in, no tunnel, no certificate.
// It keeps its data and secrets in .factory-data (or FACTORY_DATA_DIR), builds once, and listens on loopback only.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = resolve(process.env.FACTORY_DATA_DIR || join(root, ".factory-data"));
const port = process.env.PORT || "3000";

if (!/^[0-9]{1,5}$/.test(port)) {
  console.error("PORT must be a number.");
  process.exit(1);
}

mkdirSync(dataDir, { recursive: true, mode: 0o700 });

// The key that seals job environment variables. Made once and kept private to this machine.
const keyFile = join(dataDir, "secret.key");

if (!existsSync(keyFile)) {
  writeFileSync(keyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
}

chmodSync(keyFile, 0o600);

const env = {
  ...process.env,
  FACTORY_LOCAL_MODE: "1",
  FACTORY_DATABASE_PATH: join(dataDir, "factory.sqlite"),
  FACTORY_SECRET_KEY: readFileSync(keyFile, "utf8").trim(),
};

function next(args) {
  const result = spawnSync(process.execPath, [join(root, "scripts", "next.mjs"), ...args], {
    cwd: root,
    env,
    stdio: "inherit",
  });

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function newestChange(dir) {
  let newest = 0;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestChange(path) : statSync(path).mtimeMs);
  }

  return newest;
}

const buildId = join(root, ".next", "BUILD_ID");
const stale = !existsSync(buildId) || statSync(buildId).mtimeMs < Math.max(
  newestChange(join(root, "src")),
  statSync(join(root, "package.json")).mtimeMs,
  statSync(join(root, "next.config.mjs")).mtimeMs,
);

if (stale || process.argv.includes("--rebuild")) {
  console.log("Building the dashboard (first run, or the code changed)...");
  next(["build"]);
}

console.log(`Factory is starting at http://localhost:${port} (this machine only, no sign-in).`);
next(["start", "-H", "127.0.0.1", "-p", port]);
