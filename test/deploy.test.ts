import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// Stand-ins for the programs the script calls. Each notes its call, and answers from the variables a test sets.
const stubs = {
  git: `shift 2
case "$1" in
  rev-parse) if [ -f pulled ]; then echo new; else echo old; fi ;;
  pull) touch pulled; [ -z "$NEW_SCRIPT" ] || cat "$NEW_SCRIPT" > scripts/deploy.sh ;;
  diff) printf '%s\\n' "$CHANGED" ;;
esac`,
  systemctl: `case "$1" in
  cat) [ -z "$NO_BACKUP_UNIT" ] ;;
  start) [ -z "$BACKUP_FAILS" ] ;;
esac`,
  docker: `case "$*" in
  "compose ps --status running --services") printf 'factory\\nworker\\ngateway\\n' ;;
  "compose ps -aq "*) echo "$4" ;;
  inspect*worker) if [ -f slept ]; then echo "\${WORKER_STATE:-running 0}"; else echo "running 0"; fi ;;
  inspect*) echo "running 0" ;;
  *" up "*) exit "\${UP_STATUS:-0}" ;;
  *logs*worker) printf '%s\\n' "$WORKER_LOG" ;;
  *logs*gateway) printf '%s\\n' "$GATEWAY_LOG" ;;
  *check-isolation*) echo "\${ISOLATION:-ok   cannot list the data folder}"; [ -z "$ISOLATION" ] ;;
esac`,
  sleep: "touch slept",
};

describe.skipIf(process.platform === "win32")("scripts/deploy.sh", () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "factory-deploy-"));
    mkdirSync(join(folder, "bin"));
    mkdirSync(join(folder, "scripts"));
    copyFileSync("scripts/deploy.sh", join(folder, "scripts", "deploy.sh"));

    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(folder, "bin", name), `#!/bin/sh\necho "${name} $*" >> "$CALLS"\n${body}\n`, { mode: 0o755 });
    }
  });

  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  function deploy(env: Record<string, string> = {}, args: string[] = []) {
    const calls = join(folder, "calls");
    writeFileSync(calls, "");
    const run = spawnSync("sh", [join(folder, "scripts", "deploy.sh"), ...args], {
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: `${join(folder, "bin")}:${process.env.PATH}`,
        CALLS: calls,
        CHANGED: "src/workers/local.ts",
        ...env,
      },
    });
    const output = run.stdout + run.stderr;

    return {
      status: run.status,
      output,
      last: output.trim().split("\n").at(-1),
      calls: readFileSync(calls, "utf8").trim().split("\n"),
    };
  }

  const dashboardOnly = { CHANGED: "src/components/ui/button.tsx" };
  const at = (calls: string[], text: string) => calls.findIndex((call) => call.includes(text));

  test("backs up, drains and restarts the worker, checks it, and says the deploy passed", () => {
    const { status, last, calls } = deploy({
      WORKER_LOG: "[worker] No agent is ready yet, so jobs stay queued: claude.\n[worker] Job 7 finished: failed.",
      GATEWAY_LOG: "Gateway is listening on 0.0.0.0:3100, its proxy on 0.0.0.0:3101.",
    });

    expect(status).toBe(0);
    expect(last).toMatch(/^DEPLOY OK/);
    const order = [
      "systemctl start factory-backup.service",
      " pull ",
      "compose build",
      "compose stop worker",
      " up -d",
      "sleep 30",
      "check-isolation",
    ].map((text) => at(calls, text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(calls.filter((call) => /logs .*--since \d{4}-\S+Z (worker|gateway)$/.test(call))).toHaveLength(2);
    expect(readFileSync(join(folder, ".worker-commit"), "utf8")).toBe("new\n");
  });

  test("changes nothing when the backup fails", () => {
    const { status, last, calls } = deploy({ BACKUP_FAILS: "1" });

    expect(status).not.toBe(0);
    expect(last).toMatch(/^DEPLOY FAILED: .*backup/);
    expect(at(calls, " pull ")).toBe(-1);
    expect(at(calls, "compose build")).toBe(-1);
    expect(at(calls, " up ")).toBe(-1);
  });

  test("deploys without a backup where the host has no backup service", () => {
    const { status, output, calls } = deploy({ NO_BACKUP_UNIT: "1" });

    expect(status).toBe(0);
    expect(output).toContain("no backup was taken");
    expect(at(calls, "systemctl start")).toBe(-1);
  });

  test.each([
    ["a worker that fails", { WORKER_LOG: "[worker] Worker failed: COPILOT_HOME refused" }, "COPILOT_HOME refused"],
    ["a worker that keeps starting", { WORKER_LOG: "[worker] stopped: no such table" }, "no such table"],
    ["a worker place that stops", { WORKER_LOG: "[worker] Worker stopped: no slot" }, "no slot"],
    ["a worker that crashed", { WORKER_STATE: "running 3" }, "worker: running 3"],
    ["a gateway that fails", { GATEWAY_LOG: "Gateway request failed: TypeError" }, "Gateway request failed"],
    ["a gateway that crashed", { GATEWAY_LOG: "Node.js v24.14.1" }, "Node.js v24"],
    ["agents that are not kept apart", { ISOLATION: "FAIL cannot list the data folder" }, "FAIL cannot list"],
    ["a dashboard that is not healthy", { UP_STATUS: "1" }, "DEPLOY FAILED"],
  ])("fails on %s", (_name, env, shown) => {
    const { status, output, last } = deploy(env);

    expect(status).toBe(1);
    expect(output).toContain(shown);
    expect(last).toMatch(/^DEPLOY FAILED/);
  });

  test("reports every failed check, not only the first", () => {
    const { last } = deploy({ WORKER_LOG: "[worker] Worker failed: x", ISOLATION: "FAIL y" });

    expect(last).toContain("worker");
    expect(last).toContain("isolation");
  });

  test("leaves the worker and its job alone when only the dashboard changed", () => {
    const { status, last, calls } = deploy({
      ...dashboardOnly,
      // One job that lost its claim while the dashboard was away is not a broken deploy.
      WORKER_LOG: "[worker] Job 7 failed: Report ready failed\n[worker] Worker stopped: Report ready failed",
    });

    expect(status).toBe(0);
    expect(last).toMatch(/^DEPLOY OK/);
    expect(at(calls, "compose stop")).toBe(-1);
    expect(calls.filter((call) => call.includes(" up "))).toEqual([
      expect.stringMatching(/up -d --no-deps --wait factory$/),
    ]);
    expect(at(calls, "check-isolation")).toBeGreaterThan(-1);
  });

  test("still fails a dashboard-only change that leaves the worker unable to work", () => {
    expect(deploy({ ...dashboardOnly, WORKER_LOG: "[worker] Worker failed: claim request failed (500)" }).status).toBe(
      1,
    );
  });

  test("restarts the worker for a playbook, which it reads, but not for the guides", () => {
    expect(at(deploy({ CHANGED: "playbook/default.md" }).calls, "compose stop worker")).toBeGreaterThan(-1);
    rmSync(join(folder, ".worker-commit"));
    expect(at(deploy({ CHANGED: "README.md" }).calls, "compose stop")).toBe(-1);
  });

  test("--force does not wait for the running job", () => {
    expect(at(deploy({}, ["--force"]).calls, "compose stop -t 0 worker")).toBeGreaterThan(-1);
  });

  test("a pull that replaces the script does not change the run under way", () => {
    const replacement = join(folder, "replacement");
    writeFileSync(replacement, "echo REPLACED\n".repeat(2000));
    const { status, output } = deploy({ NEW_SCRIPT: replacement });

    expect(status).toBe(0);
    expect(output).not.toContain("REPLACED");
  });
});
