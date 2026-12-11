import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, test } from "vitest";
import { createLocalWorkspace, type LocalWorkspaceConfiguration } from "../src/workspaces/local.ts";

let fixture: string;
let config: LocalWorkspaceConfiguration;
let commit: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
  }).trim();
}

beforeEach(async () => {
  fixture = await mkdtemp(resolve("test", ".workspaces-test-"));
  const repositoryPath = join(fixture, "repository");
  const workspaceRoot = join(fixture, "workspaces");
  await mkdir(repositoryPath);
  await mkdir(workspaceRoot);
  git(repositoryPath, "init", "-q");
  git(repositoryPath, "config", "user.name", "Test");
  git(repositoryPath, "config", "user.email", "test@example.invalid");
  await writeFile(join(repositoryPath, "tracked.txt"), "committed\n");
  git(repositoryPath, "add", "tracked.txt");
  git(repositoryPath, "commit", "-m", "initial");
  commit = git(repositoryPath, "rev-parse", "HEAD");
  config = { repositoryPath, workspaceRoot };
}, 30_000);

afterEach(async () => {
  if (fixture) {
    await rm(fixture, { recursive: true, force: true });
  }
}, 30_000);

test("creates a separate branch at the requested commit without changing the source checkout", async () => {
  await writeFile(join(config.repositoryPath, "tracked.txt"), "uncommitted source change\n");
  const workspace = await createLocalWorkspace(config, { jobId: "job-1", branch: "jobs/job-1", commit });

  assert.equal(workspace.path, join(await realpath(config.workspaceRoot), "job-1"));
  assert.equal(git(workspace.path, "branch", "--show-current"), "jobs/job-1");
  assert.equal(git(workspace.path, "rev-parse", "HEAD"), commit);
  assert.equal(await readFile(join(workspace.path, "tracked.txt"), "utf8"), "committed\n");
  assert.equal(await readFile(join(config.repositoryPath, "tracked.txt"), "utf8"), "uncommitted source change\n");
  assert.equal(git(config.repositoryPath, "rev-parse", "refs/heads/jobs/job-1"), commit);
});

test("rejects unsafe IDs, branches, and revision expressions before creating anything", async () => {
  for (const jobId of ["../escape", ".", "a/b", "CON", "a;echo", ""]) {
    await assert.rejects(createLocalWorkspace(config, { jobId, branch: "jobs/safe", commit }), /job ID/);
  }
  for (const branch of ["-option", "jobs/../escape", "jobs/bad.lock", "jobs/a b", "jobs/a;echo"]) {
    await assert.rejects(createLocalWorkspace(config, { jobId: "safe", branch, commit }));
  }
  for (const revision of ["HEAD", `${commit}^`, commit.slice(0, 7), "-bad", "f".repeat(40)]) {
    await assert.rejects(createLocalWorkspace(config, { jobId: "safe", branch: "jobs/safe", commit: revision }));
  }
  assert.equal(git(config.repositoryPath, "branch", "--list", "jobs/*"), "");
});

test("rejects non-commit objects and object IDs of the wrong format", async () => {
  const blob = git(config.repositoryPath, "rev-parse", "HEAD:tracked.txt");
  await assert.rejects(
    createLocalWorkspace(config, { jobId: "one", branch: "jobs/one", commit: blob }),
    /not a commit/,
  );
  await assert.rejects(
    createLocalWorkspace(config, { jobId: "one", branch: "jobs/one", commit: "a".repeat(64) }),
    /object format/,
  );
});

test("preserves existing destinations and branches, including failed reservations", async () => {
  await mkdir(join(config.workspaceRoot, "existing"));
  await writeFile(join(config.workspaceRoot, "existing", "keep.txt"), "keep");
  await assert.rejects(
    createLocalWorkspace(config, { jobId: "existing", branch: "jobs/new", commit }),
    /already exists/,
  );
  assert.equal(await readFile(join(config.workspaceRoot, "existing", "keep.txt"), "utf8"), "keep");

  git(config.repositoryPath, "branch", "jobs/existing");
  await assert.rejects(
    createLocalWorkspace(config, { jobId: "reserved", branch: "jobs/existing", commit }),
    /Git worktree failed/,
  );
  await writeFile(join(config.workspaceRoot, "reserved", "keep.txt"), "keep");
  await assert.rejects(
    createLocalWorkspace(config, { jobId: "reserved", branch: "jobs/other", commit }),
    /already exists/,
  );
  assert.equal(await readFile(join(config.workspaceRoot, "reserved", "keep.txt"), "utf8"), "keep");
  assert.equal(git(config.repositoryPath, "rev-parse", "refs/heads/jobs/existing"), commit);
});

test("concurrent attempts cannot share a job destination", async () => {
  const results = await Promise.allSettled([
    createLocalWorkspace(config, { jobId: "same", branch: "jobs/first", commit }),
    createLocalWorkspace(config, { jobId: "same", branch: "jobs/second", commit }),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.equal(git(join(config.workspaceRoot, "same"), "rev-parse", "HEAD"), commit);
});

test("ignores inherited Git repository and configuration overrides", async () => {
  const previous = {
    dir: process.env.GIT_DIR,
    count: process.env.GIT_CONFIG_COUNT,
    key: process.env.GIT_CONFIG_KEY_0,
    value: process.env.GIT_CONFIG_VALUE_0,
  };
  process.env.GIT_DIR = join(fixture, "nonexistent");
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "core.bare";
  process.env.GIT_CONFIG_VALUE_0 = "true";
  try {
    const workspace = await createLocalWorkspace(config, { jobId: "clean", branch: "jobs/clean", commit });
    assert.equal(workspace.commit, commit);
  } finally {
    for (const [name, value] of Object.entries({
      GIT_DIR: previous.dir,
      GIT_CONFIG_COUNT: previous.count,
      GIT_CONFIG_KEY_0: previous.key,
      GIT_CONFIG_VALUE_0: previous.value,
    })) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

test("rejects relative, nested, non-repository, and overlapping configured paths", async () => {
  const request = { jobId: "one", branch: "jobs/one", commit };
  await assert.rejects(createLocalWorkspace({ ...config, repositoryPath: "relative" }, request), /absolute/);
  await assert.rejects(createLocalWorkspace({ ...config, workspaceRoot: "relative" }, request), /absolute/);
  await assert.rejects(
    createLocalWorkspace({ ...config, repositoryPath: config.workspaceRoot }, request),
    /Git rev-parse failed|worktree root/,
  );
  await assert.rejects(createLocalWorkspace({ ...config, workspaceRoot: config.repositoryPath }, request), /separate/);
  await assert.rejects(createLocalWorkspace({ ...config, workspaceRoot: fixture }, request), /separate/);
  await mkdir(join(config.repositoryPath, "subdirectory"));
  await assert.rejects(
    createLocalWorkspace({ ...config, repositoryPath: join(config.repositoryPath, "subdirectory") }, request),
    /worktree root/,
  );
});

test.skipIf(process.platform === "win32")("refuses a pre-existing symlink destination", async () => {
  const outside = join(fixture, "outside");
  await mkdir(outside);
  await symlink(outside, join(config.workspaceRoot, "link"));
  await assert.rejects(createLocalWorkspace(config, { jobId: "link", branch: "jobs/link", commit }), /already exists/);
});
