import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
});
