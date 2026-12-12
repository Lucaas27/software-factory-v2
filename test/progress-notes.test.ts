import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { AgentRun, RunnerConfiguration } from "../src/agents/runner.ts";
import { maskNote, readAgentNotes } from "../src/progress/notes.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";

test("only complete lines become agent notes, and secrets are masked", () => {
  expect(readAgentNotes("one\ntwo")).toEqual({ notes: ["one"], consumed: 4 });
  expect(readAgentNotes("partial")).toEqual({ notes: [], consumed: 0 });
  expect(readAgentNotes("  a  \n\n b\n").notes).toEqual(["a", "b"]);
  expect(maskNote("token=abcd1234 ok", ["abcd1234", "ab"])).toBe("token=•••• ok");
  // Masked before a long line is cut, so no half of a value is left at the end.
  expect(readAgentNotes(`${"a".repeat(395)}abcd1234\n`, ["abcd1234"]).notes).toEqual([`${"a".repeat(395)}••••`]);
});

test("notes arrive with heartbeats and reports, are masked, capped, and need a live lease", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".factory-notes-"));
  const path = join(dir, "factory.sqlite");
  const key = randomBytes(32);
  const jobs = new JobStore(path, { secretKey: key });
  const claims = new ClaimStore(path, { secretKey: key });
  const workers = new WorkerCredentialStore(path);
  const api = createWorkerApi({ claims });

  try {
    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const { job } = jobs.createIdempotent(
      {
        repositoryId: "github:o/r",
        title: "T",
        description: "",
        provider: "claude",
        workerId: null,
        changeType: "feat",
      },
      randomUUID(),
      [{ name: "API_TOKEN", value: "hunter2-secret" }],
    );
    const lease = claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    const post = (action: "heartbeat" | "report", body: object) =>
      api(
        action,
        new Request("https://f.example", {
          method: "POST",
          headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
          body: JSON.stringify({ attemptId: lease.attemptId, generation: lease.generation, ...body }),
        }),
      );

    expect(
      (await post("heartbeat", { notes: { worker: ["Started."], agent: ["Used hunter2-secret here."] } })).status,
    ).toBe(200);
    expect((await post("report", { state: "working", notes: { worker: ["Working."] } })).status).toBe(200);
    expect((await post("heartbeat", { notes: { worker: Array(11).fill("x") } })).status).toBe(400);

    const notes = jobs.notes(job.id);
    expect(notes.map((note) => [note.source, note.text])).toEqual([
      ["worker", "Started."],
      ["agent", "Used •••• here."],
      ["worker", "Working."],
    ]);
    expect(JSON.stringify(notes)).not.toContain("hunter2");

    const message = `The agent said: ${"é".repeat(3_900)}\n\nDone.`;
    expect((await post("heartbeat", { notes: { worker: [message, ...Array(9).fill("é".repeat(400))] } })).status).toBe(
      200,
    );
    expect(jobs.notes(job.id, 1_000).map((note) => note.text)).toContain(message);

    for (let batch = 0; batch < 35; batch++) {
      await post("heartbeat", { notes: { worker: Array.from({ length: 10 }, (_, index) => `n${batch}-${index}`) } });
    }
    expect(jobs.notes(job.id, 1_000)).toHaveLength(300);
    expect(jobs.notes(job.id, 5).map((note) => note.text)).toEqual(["n34-5", "n34-6", "n34-7", "n34-8", "n34-9"]);

    const stale = await api(
      "heartbeat",
      new Request("https://f.example", {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({
          attemptId: lease.attemptId,
          generation: lease.generation + 1,
          notes: { worker: ["no"] },
        }),
      }),
    );
    expect(stale.status).toBe(409);
  } finally {
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function workerFixture(root: string, provider: "claude" | "codex" | "copilot" = "claude") {
  const jobId = randomUUID();
  const attemptId = randomUUID();
  const job = {
    id: jobId,
    repositoryId: "github:owner/repo",
    title: "Implement",
    description: "Changes",
    provider,
    workerId: null,
    changeType: "feat" as const,
    state: "claimed" as const,
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const workspace = { path: join(root, "job"), branch: "feat/x", commit: "a".repeat(40) };
  const calls: { action: string; body: Record<string, any> }[] = [];
  const checks: string[] = [];
  const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const action = String(input).split("/").pop()!;
    const body = JSON.parse(String(init?.body));
    calls.push({ action, body });
    if (action === "claim") {
      const repository = { provider: "github", owner: "owner", name: "repo", defaultBranch: "main", checks };
      return Response.json({
        lease: { attemptId, generation: 1, expiresAt: Date.now() + 60_000, job, repository },
        serverNow: Date.now(),
      });
    }
    if (action === "heartbeat") return Response.json({ expiresAt: Date.now() + 60_000, serverNow: Date.now() });
    return Response.json({ job: { id: jobId, state: body.state } });
  });
  let prompt = "";
  let progressFile = "";
  const start = vi.fn(async (config: RunnerConfiguration, text: string): Promise<AgentRun> => {
    prompt = text;
    progressFile = config.env.FACTORY_PROGRESS_FILE ?? "";
    appendFileSync(progressFile, "I read the task.\nI changed one file.\nhalf a li");
    return { completion: Promise.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" }), stop: async () => {} };
  });
  const options: WorkerExecutionOptions = {
    apiUrl: "https://factory.example",
    credential: `worker_${"a".repeat(43)}`,
    repositories: new Map([
      [job.repositoryId, { repositoryPath: "/repo", workspaceRoot: root, baseCommit: "a".repeat(40) }],
    ]),
    runner: {
      executable: "agent",
      env: { PATH: "/bin", HOME: "/home/agent" },
      timeoutMs: 60_000,
      maxOutputBytes: 10_000,
    },
    supportedProviders: [provider],
    platform: "linux",
    fetch: fetchStub as typeof fetch,
    start,
    createWorkspace: async () => {
      mkdirSync(join(workspace.path, ".factory"), { recursive: true });
      writeFileSync(join(workspace.path, ".factory", "playbook.md"), "Always say hello.");
      return workspace;
    },
    verify: async () => true,
    listCommits: async () => [],
    inspectRepositoryConfig: async () => [],
    gitDirectories: async () => [],
  };

  return { options, calls, checks, prompt: () => prompt, progressFile: () => progressFile };
}

test("the agent gets the playbook and a progress file, and its lines reach the factory", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-progress-"));

  try {
    const f = workerFixture(root);
    await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });

    expect(f.prompt()).toContain("# Playbook");
    expect(f.prompt()).toContain("Plain language");
    expect(f.prompt()).toContain("Always say hello.");
    expect(f.prompt()).toContain("FACTORY_PROGRESS_FILE");
    // The factory's files have a folder of their own, so an agent's sandbox can be opened to just that folder.
    expect(f.progressFile()).toBe(join(root, "job.factory", "progress"));

    const reports = f.calls.filter((call) => call.action === "report");
    const workerNotes = reports.flatMap((call) => call.body.notes?.worker ?? []);
    const agentNotes = reports.flatMap((call) => call.body.notes?.agent ?? []);

    expect(workerNotes[0]).toContain("Started work on branch feat/x");
    expect(workerNotes).toContain("The checks passed.");
    expect(agentNotes).toEqual(["I read the task.", "I changed one file."]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a progress file replaced by a link is ignored", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-progress-link-"));

  try {
    const f = workerFixture(root);
    writeFileSync(join(root, "secret.txt"), "private line\n");
    f.options.start = vi.fn(async (config: RunnerConfiguration): Promise<AgentRun> => {
      symlinkSync(join(root, "secret.txt"), config.env.FACTORY_PROGRESS_FILE!);
      return { completion: Promise.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" }), stop: async () => {} };
    });
    await executeOneJob(f.options);

    expect(JSON.stringify(f.calls)).not.toContain("private line");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("committing in a real worktree needs only these parts of the repository's Git folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-gitdirs-"));
  const repository = join(root, "repo");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repository, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);

  try {
    mkdirSync(repository);
    git("init", "--quiet", "--initial-branch=main");
    git("commit", "--quiet", "--allow-empty", "-m", "chore: start");
    git("worktree", "add", "--quiet", "-b", "feat/x", join(root, "job"));
    const f = workerFixture(root, "codex");
    let writable: readonly string[] = [];
    const start = f.options.start!;
    f.options.start = vi.fn(async (...input: Parameters<typeof start>) => {
      writable = input[0].writableDirectories ?? [];
      return start(...input);
    });
    delete f.options.gitDirectories;
    await executeOneJob(f.options);

    const gitFolder = join(realpathSync(repository), ".git");
    expect(writable.filter((path) => path.startsWith(gitFolder))).toEqual([
      join(gitFolder, "worktrees", "job"),
      join(gitFolder, "objects"),
      join(gitFolder, "refs"),
      join(gitFolder, "logs"),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const provider of ["codex", "copilot"] as const) {
  test(`${provider} may write its factory files and commit, but not change the repository's settings`, async () => {
    const root = mkdtempSync(join(tmpdir(), "factory-writable-"));

    try {
      const f = workerFixture(root, provider);
      let seen: RunnerConfiguration | undefined;
      const start = f.options.start!;
      f.options.start = vi.fn(async (...input: Parameters<typeof start>) => {
        seen = input[0];
        return start(...input);
      });
      f.options.gitDirectories = async () => ["/repo/.git/worktrees/job", "/repo/.git/objects"];
      f.options.extraWritableDirectories = ["/opt/sdk/bin/cache"];
      await executeOneJob(f.options);

      expect(seen!.writableDirectories).toEqual([
        join(root, "job.factory"),
        "/home/agent",
        "/repo/.git/worktrees/job",
        "/repo/.git/objects",
        "/opt/sdk/bin/cache",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test(`${provider}'s closing message is shown, and a resumed session's tokens are counted once`, async () => {
    const root = mkdtempSync(join(tmpdir(), "factory-resumed-"));

    try {
      const f = workerFixture(root, provider);
      const sessionId = randomUUID();
      let runs = 0;
      // Both report the whole session's tokens again on a resumed run.
      const totals = [
        { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 0, costUsd: null },
        { inputTokens: 150, outputTokens: 25, cacheReadTokens: 90, cacheWriteTokens: 0, costUsd: null },
      ];
      f.options.runCheck = vi.fn(async () => ({ passed: runs > 1, output: "boom" }));
      f.checks.push("npm test");
      f.options.start = vi.fn(
        async (): Promise<AgentRun> => ({
          completion: Promise.resolve({ sessionId, stdout: "", stderr: "", usage: totals[runs++], reply: "All done." }),
          stop: async () => {},
        }),
      );
      await executeOneJob(f.options);

      expect(
        f.calls
          .filter((call) => call.action === "usage")
          .map((call) => [call.body.inputTokens, call.body.outputTokens, call.body.cacheReadTokens]),
      ).toEqual([
        [100, 10, 40],
        [50, 15, 50],
      ]);
      expect(JSON.stringify(f.calls)).toContain("The agent said: All done.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
