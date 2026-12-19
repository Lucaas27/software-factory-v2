#!/usr/bin/env node
// One command to run the factory on this machine: no sign-in, no tunnel, no certificate.
// It keeps its data and secrets in .factory-data (or FACTORY_DATA_DIR), builds once, and listens on loopback only.
// With --sign-in it requires GitHub or OIDC sign-in instead, so an HTTPS proxy on this machine can serve it to
// other devices. The worker is the same either way.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = resolve(process.env.FACTORY_DATA_DIR || join(root, ".factory-data"));
const port = process.env.PORT || "3000";
// Loopback unless a container asks otherwise: the container's own network is the boundary there.
const host = process.env.FACTORY_HOST || "127.0.0.1";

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

const signIn = process.argv.includes("--sign-in");
// Two containers can share the work: --web serves the dashboard only, --worker runs the jobs only.
const webOnly = process.argv.includes("--web");
const workerOnly = process.argv.includes("--worker");
// --gateway passes jobs' calls on to the services they were given; it serves no dashboard and runs no jobs.
const gatewayOnly = process.argv.includes("--gateway");
const env = {
  ...process.env,
  FACTORY_LOCAL_MODE: "1",
  // Tells the dashboard that jobs run here, so there are no workers to enroll.
  FACTORY_BUILTIN_WORKER: "1",
  FACTORY_DATABASE_PATH: join(dataDir, "factory.sqlite"),
  // The Source page reads the worker's checkouts here, read only.
  // With a user of their own, agents keep their checkouts and sign-ins in that user's folder.
  FACTORY_SOURCE_DIR: (process.env.FACTORY_AGENT_USER && process.env.FACTORY_AGENT_DIR) || join(dataDir, "worker"),
  FACTORY_SECRET_KEY: readFileSync(keyFile, "utf8").trim(),
};

// The Slack alert address and the deploy secret are for the dashboard only. A worker or gateway process never keeps
// them, even if they were set.
if (workerOnly || gatewayOnly) {
  for (const name of Object.keys(env)) {
    if (name.startsWith("FACTORY_NOTIFY_SLACK_") || name === "FACTORY_DEPLOY_SECRET") {
      Reflect.deleteProperty(env, name);
    }
  }
}

if (signIn) {
  delete env.FACTORY_LOCAL_MODE;

  // Kept between starts, so a restart does not sign everyone out.
  const sessionKeyFile = join(dataDir, "session.key");

  if (!workerOnly && !env.FACTORY_SESSION_SECRET) {
    if (!existsSync(sessionKeyFile)) {
      writeFileSync(sessionKeyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
    }

    chmodSync(sessionKeyFile, 0o600);
    env.FACTORY_SESSION_SECRET = readFileSync(sessionKeyFile, "utf8").trim();
  }
}

// `npm run local -- login claude` (or codex): sign the agent in for the factory, in the browser, once.
const loginAt = process.argv.indexOf("login");

if (loginAt !== -1) {
  const provider = process.argv[loginAt + 1] || "claude";
  const { signInLocalAgent } = await import(pathToFileURL(join(root, "src", "workers", "local.ts")).href);

  try {
    const code = await signInLocalAgent({
      dataDir,
      databasePath: env.FACTORY_DATABASE_PATH,
      secretKey: Buffer.from(env.FACTORY_SECRET_KEY, "base64url"),
      provider,
      environment: process.env,
    });

    if (code === 0) {
      console.log(`${provider} is signed in for the factory. Start it with: npm run local`);
    }

    process.exit(code);
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exit(1);
  }
}

if (gatewayOnly) {
  const { startGateway } = await import(pathToFileURL(join(root, "src", "gateway", "server.ts")).href);
  const gateway = startGateway({
    databasePath: env.FACTORY_DATABASE_PATH,
    secretKey: Buffer.from(env.FACTORY_SECRET_KEY, "base64url"),
    host,
    port: 3100,
    proxyPort: 3101,
    authorityDirectory: join(dataDir, "proxy"),
    // The same two conditions the dashboard adds connections under: with sign-in off, none are served.
    enabled: Boolean(env.FACTORY_PUBLIC_ORIGIN && env.FACTORY_AGENT_USER),
  });
  gateway.on("listening", () => console.log(`Gateway is listening on ${host}:3100, its proxy on ${host}:3101.`));
  await new Promise((done) => {
    const close = () => {
      gateway.close(done);
      gateway.closeAllConnections();
    };
    process.on("SIGINT", close);
    process.on("SIGTERM", close);
  });
  process.exit(0);
}

// The certificate jobs trust for the hosts of protected secrets. Made once, by the service the others wait for.
if (!workerOnly) {
  const { ensureAuthority } = await import(pathToFileURL(join(root, "src", "gateway", "authority.ts")).href);
  ensureAuthority(join(dataDir, "proxy"));
}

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

// Fail before building when the sign-in settings are incomplete.
if (signIn && !workerOnly) {
  const { readServerAuthConfig } = await import(pathToFileURL(join(root, "src", "server", "auth", "config.ts")).href);

  try {
    readServerAuthConfig(env);
  } catch (error) {
    console.error(String(error?.message ?? error));
    console.error("--sign-in needs FACTORY_PUBLIC_ORIGIN and one GitHub or OIDC group (see .env.example).");
    process.exit(1);
  }
}

const buildId = join(root, ".next", "BUILD_ID");
const stale =
  !existsSync(buildId) ||
  statSync(buildId).mtimeMs <
    Math.max(
      newestChange(join(root, "src")),
      statSync(join(root, "package.json")).mtimeMs,
      statSync(join(root, "next.config.mjs")).mtimeMs,
    );

if (!workerOnly && (stale || process.argv.includes("--rebuild"))) {
  console.log("Building the dashboard (first run, or the code changed)...");
  next(["build"]);
}

const databasePath = env.FACTORY_DATABASE_PATH;
// A worker in its own container reaches the dashboard over the network.
const apiUrl = process.env.FACTORY_API_URL || `http://127.0.0.1:${port}`;
const { runLocalWorker } = await import(pathToFileURL(join(root, "src", "workers", "local.ts")).href);

console.log(
  workerOnly
    ? `Worker is starting for the dashboard at ${apiUrl}.`
    : signIn
      ? `Factory is starting on ${host}:${port} with sign-in. Open it at ${env.FACTORY_PUBLIC_ORIGIN}.`
      : `Factory is starting at http://localhost:${port} (this machine only, no sign-in).`,
);

const server = workerOnly
  ? undefined
  : spawn(process.execPath, [join(root, "scripts", "next.mjs"), "start", "-H", host, "-p", port], {
      cwd: root,
      env,
      stdio: "inherit",
    });
// The first stop signal of a worker only stops it taking jobs; a second one stops it at once.
const drain = new AbortController();
const controller = new AbortController();
let stopping = false;

function stop() {
  if (workerOnly && !drain.signal.aborted) {
    console.log("[worker] Draining: no new jobs, and the running one finishes first.");
    drain.abort();
    return;
  }

  stopping = true;
  controller.abort();
  server?.kill("SIGTERM");
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
server?.on("exit", (code) => {
  controller.abort();
  process.exit(stopping ? 0 : (code ?? 1));
});

async function serverReady() {
  for (let attempt = 0; attempt < 120 && !controller.signal.aborted; attempt++) {
    try {
      await fetch(`${apiUrl}/api/v1/workers/claim`, { method: "POST", body: "{}" });

      return true;
    } catch {
      await sleep(500);
    }
  }

  return false;
}

if (!webOnly && (await serverReady())) {
  // The worker for this machine registers itself. If it stops after a failure it starts again shortly.
  while (!controller.signal.aborted && !drain.signal.aborted) {
    try {
      await runLocalWorker({
        dataDir,
        databasePath,
        apiUrl,
        signal: controller.signal,
        drain: drain.signal,
        environment: env,
        log: (message) => console.log(`[worker] ${message}`),
      });
    } catch (error) {
      console.error(`[worker] stopped: ${String(error?.message ?? error).slice(0, 300)}`);
    }

    if (!controller.signal.aborted && !drain.signal.aborted) {
      await sleep(5_000, undefined, { signal: controller.signal }).catch(() => {});
    }
  }
}

if (workerOnly) {
  process.exit(drain.signal.aborted || stopping ? 0 : 1);
}
