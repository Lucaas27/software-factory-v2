import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const sha = "60de6eb4bb460fcfee7fb77e84634fb147c4e552";

describe.skipIf(process.platform === "win32")("scripts/deploy-watch.sh", () => {
  let folder: string;
  let deployDir: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "factory-deploy-watch-"));
    deployDir = join(folder, "data", "deploy");
    mkdirSync(deployDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  // A stand-in for deploy.sh that prints what a test gives it and notes that it ran.
  function run(lines: string, status = 0) {
    const script = join(folder, "fake-deploy.sh");
    writeFileSync(script, `#!/bin/sh\ntouch "${folder}/ran"\nprintf '%s\\n' ${lines}\nexit ${status}\n`, {
      mode: 0o755,
    });

    return spawnSync("sh", ["scripts/deploy-watch.sh"], {
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH,
        FACTORY_DEPLOY_DIR: deployDir,
        FACTORY_DEPLOY_SCRIPT: script,
        FACTORY_DEPLOY_LOG: join(folder, "deploy.log"),
      },
    });
  }

  const request = () =>
    writeFileSync(join(deployDir, "request.json"), JSON.stringify({ sha, at: "x", receivedAt: "y" }));
  const result = () => JSON.parse(readFileSync(join(deployDir, "result.json"), "utf8"));

  test("a request runs the deploy once and leaves its result for the factory to tell", () => {
    request();
    const done = run(`"Building..." "DEPLOY OK: ${sha} is running, and the worker is fine."`);

    expect(done.status).toBe(0);
    expect(existsSync(join(folder, "ran"))).toBe(true);
    expect(existsSync(join(deployDir, "request.json"))).toBe(false);
    expect(result()).toMatchObject({
      ok: true,
      commit: sha,
      summary: `DEPLOY OK: ${sha} is running, and the worker is fine.`,
    });
    expect(readFileSync(join(folder, "deploy.log"), "utf8")).toContain("Building...");
  });

  test("a failed deploy is reported with its reason", () => {
    request();
    run(`"Backing up..." "DEPLOY FAILED: the backup failed, so nothing was changed"`, 1);

    expect(result()).toMatchObject({
      ok: false,
      commit: null,
      summary: "DEPLOY FAILED: the backup failed, so nothing was changed",
    });
  });

  test("a deploy that ends without saying how it went counts as failed", () => {
    request();
    run(`"Building..."`, 0);

    expect(result()).toMatchObject({
      ok: false,
      summary: "DEPLOY FAILED: the deploy ended without saying how it went",
    });
  });

  test("quotes and backslashes in the reason still make valid JSON", () => {
    request();
    run(`'DEPLOY FAILED: the "worker" logged C:\\path'`, 1);

    expect(result().summary).toBe('DEPLOY FAILED: the "worker" logged C:\\path');
  });

  test("with no request it does nothing", () => {
    const done = run(`"DEPLOY OK: ${sha}"`);

    expect(done.status).toBe(0);
    expect(existsSync(join(folder, "ran"))).toBe(false);
    expect(existsSync(join(deployDir, "result.json"))).toBe(false);
  });
  test("a file planted in the folder is never written through", () => {
    const outside = join(folder, "outside");
    writeFileSync(outside, "keep");
    symlinkSync(outside, join(deployDir, ".result.tmp"));
    request();
    run(`"DEPLOY OK: ${sha} is running."`);

    expect(readFileSync(outside, "utf8")).toBe("keep");
    expect(result()).toMatchObject({ ok: true });
  });

  test("a deploy that is stopped halfway still leaves a result", async () => {
    const script = join(folder, "slow-deploy.sh");
    writeFileSync(script, `#!/bin/sh\ntouch "${folder}/ran"\nsleep 30\n`, { mode: 0o755 });
    request();
    const child = spawn("sh", ["scripts/deploy-watch.sh"], {
      detached: true,
      stdio: "ignore",
      env: { NODE_ENV: "test", PATH: process.env.PATH, FACTORY_DEPLOY_DIR: deployDir, FACTORY_DEPLOY_SCRIPT: script },
    });
    const exited = new Promise((done) => child.on("exit", done));

    for (let i = 0; i < 100 && !existsSync(join(folder, "ran")); i++) {
      await new Promise((done) => setTimeout(done, 50));
    }
    // As systemd does when the deploy runs too long: every process of the service is stopped.
    process.kill(-child.pid!, "SIGTERM");
    await exited;

    expect(result()).toMatchObject({
      ok: false,
      summary: "DEPLOY FAILED: the deploy was stopped before it finished",
    });
  });
  test("as root, it reaches the folder even though the dashboard's user cannot pass through the folders above it", () => {
    // Docker keeps its volumes in a folder only root can pass through. These stand-ins act as root, and the dropped
    // user cannot pass through the folder above the deploy folder.
    const bin = join(folder, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 });
    writeFileSync(
      join(bin, "setpriv"),
      `#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done; shift\nchmod 000 "${join(folder, "data")}"\nstatus=0; "$@" || status=$?\nchmod 755 "${join(folder, "data")}"\nexit $status\n`,
      { mode: 0o755 },
    );
    const script = join(folder, "fake-deploy.sh");
    writeFileSync(script, `#!/bin/sh\necho "DEPLOY OK: ${sha} is running."\n`, { mode: 0o755 });
    request();

    const done = spawnSync("sh", ["scripts/deploy-watch.sh"], {
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: `${bin}:${process.env.PATH}`,
        FACTORY_DEPLOY_DIR: deployDir,
        FACTORY_DEPLOY_SCRIPT: script,
      },
    });

    expect(done.status, done.stderr).toBe(0);
    expect(existsSync(join(deployDir, "request.json"))).toBe(false);
    expect(result()).toMatchObject({ ok: true, commit: sha });
  });
});
