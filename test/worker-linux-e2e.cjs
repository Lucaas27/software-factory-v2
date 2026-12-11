const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { devNull, tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { startSupervisedCommand } = require("../src/agents/runner.ts");
const { createWorkerApi } = require("../src/server/workers/api.ts");
const { ClaimStore } = require("../src/storage/claims.ts");
const { JobStore } = require("../src/storage/jobs.ts");
const { WorkerCredentialStore } = require("../src/workers/credentials.ts");
const { executeOneJob } = require("../src/workers/execution.ts");

test("a worker runs a claimed job in a real worktree and verifies it before handoff", {
  skip: process.platform === "win32",
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-worker-e2e-"));
  const repositoryPath = join(root, "repository");
  const workspaceRoot = join(root, "workspaces");
  const agentPath = join(root, "fake-agent.cjs");
  const database = join(root, "factory.sqlite");
  mkdirSync(repositoryPath);
  mkdirSync(workspaceRoot);

  function git(args, cwd = repositoryPath) {
    return execFileSync("git", ["-c", `core.hooksPath=${devNull}`, ...args], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_TERMINAL_PROMPT: "0",
      },
    }).trim();
  }

  git(["init", "-b", "main"]);
  git(["config", "user.email", "worker-test@example.invalid"]);
  git(["config", "user.name", "Factory Test"]);
  writeFileSync(join(repositoryPath, "README"), "original\n");
  git(["add", "README"]);
  git(["commit", "-m", "initial"]);
  const commit = git(["rev-parse", "HEAD"]);
  writeFileSync(agentPath, `
    const fs = require("node:fs");
    if (process.argv.includes("--help")) {
      process.stdout.write("--print --output-format --permission-mode --resume");
    } else {
      process.stdin.resume();
      process.stdin.on("end", () => {
        fs.writeFileSync("generated.txt", "worker change\\n");
        process.stdout.write(JSON.stringify({
          session_id: "11111111-1111-4111-8111-111111111111",
          is_error: false
        }));
      });
    }
  `);

  const jobs = new JobStore(database);
  const claims = new ClaimStore(database);
  const workers = new WorkerCredentialStore(database);

  try {
    const repositoryId = randomUUID();
    const job = jobs.create({
      repositoryId,
      title: "Generate a file",
      description: "Test a local worker",
      provider: "claude",
      workerId: null,
    }).job;
    const enrollment = workers.issueEnrollment({ name: "test worker", providers: ["claude"] });
    const { credential } = workers.redeemEnrollment(enrollment.token);
    const handler = createWorkerApi({ claims, workers });
    const fetch = async (input, init) => {
      const request = new Request(input, init);
      const action = new URL(request.url).pathname.split("/").at(-1);
      assert.ok(["claim", "heartbeat", "report"].includes(action));
      return handler(action, request);
    };

    const result = await executeOneJob({
      apiUrl: "https://factory.example",
      credential,
      repositories: new Map([[repositoryId, { repositoryPath, workspaceRoot, baseCommit: commit }]]),
      runners: {
        claude: {
          executable: process.execPath,
          executableArguments: [agentPath],
          env: { PATH: process.env.PATH, HOME: root },
          timeoutMs: 5_000,
          maxOutputBytes: 16_384,
        },
      },
      fetch,
      verify: async ({ workspace, signal }) => {
        assert.equal(readFileSync(join(workspace.path, "generated.txt"), "utf8"), "worker change\n");
        const command = await startSupervisedCommand({
          executable: "git",
          args: ["diff", "--check"],
          cwd: workspace.path,
          env: { PATH: process.env.PATH },
          timeoutMs: 5_000,
          maxOutputBytes: 16_384,
        }, signal);
        return (await command.completion).code === 0;
      },
    });

    assert.equal(result.status, "ready");
    assert.equal(jobs.get(job.id).state, "ready");
    assert.equal(result.workspace.branch, `jobs/${job.id}-1`);
    assert.equal(git(["branch", "--show-current"], result.workspace.path), result.workspace.branch);
    assert.equal(git(["status", "--porcelain"]), "");
    assert.equal(readFileSync(join(result.workspace.path, "generated.txt"), "utf8"), "worker change\n");
  } finally {
    workers.close();
    claims.close();
    jobs.close();
    rmSync(root, { recursive: true, force: true });
  }
});
