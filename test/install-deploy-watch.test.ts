import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

describe.skipIf(process.platform === "win32")("scripts/install-deploy-watch.sh", () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "factory-install-watch-"));
    mkdirSync(join(folder, "bin"));
    mkdirSync(join(folder, "units"));
    const stubs: Record<string, string> = {
      docker: `case "$*" in
  "compose ps -q factory") echo abc123 ;;
  inspect*) echo "$DATA_DIR" ;;
esac`,
      systemctl: "",
    };

    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(folder, "bin", name), `#!/bin/sh\necho "${name} $*" >> "$CALLS"\n${body}\n`, { mode: 0o755 });
    }
  });

  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  function install(dataDir: string) {
    return spawnSync("sh", ["scripts/install-deploy-watch.sh"], {
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: `${join(folder, "bin")}:${process.env.PATH}`,
        CALLS: join(folder, "calls"),
        DATA_DIR: dataDir,
        FACTORY_UNIT_DIR: join(folder, "units"),
      },
    });
  }

  test("it writes units that watch the data volume's deploy folder and run the watcher from this checkout", () => {
    const done = install("/var/lib/docker/volumes/factory-data/_data");
    const path = readFileSync(join(folder, "units", "factory-deploy.path"), "utf8");
    const service = readFileSync(join(folder, "units", "factory-deploy.service"), "utf8");

    expect(done.status, done.stderr).toBe(0);
    expect(path).toContain("PathExists=/var/lib/docker/volumes/factory-data/_data/deploy/request.json");
    expect(service).toContain(`ExecStart=/bin/sh ${resolve("scripts/deploy-watch.sh")}`);
    expect(service).toContain("Environment=FACTORY_DEPLOY_DIR=/var/lib/docker/volumes/factory-data/_data/deploy");
    expect(service).toContain("Type=oneshot");
    expect(service).toContain("Environment=HOME=/root");
    // A deploy waits for the running job, which can take a while.
    expect(service).toContain("TimeoutStartSec=2h");
    const calls = readFileSync(join(folder, "calls"), "utf8");
    // The folder is made inside the container, so it belongs to the user the dashboard runs as.
    expect(calls).toContain("docker compose exec -T factory mkdir -p /data/deploy");
    expect(calls).toContain("systemctl daemon-reload");
    expect(calls).toContain("systemctl enable --now factory-deploy.path");
  });

  test("it stops when it cannot find the data volume", () => {
    const done = install("");

    expect(done.status).not.toBe(0);
    expect(done.stderr).toContain("data volume");
  });
});
