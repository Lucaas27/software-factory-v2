import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { maskNote, readAgentNotes } from "../src/progress/notes.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";
import type { AgentRun, RunnerConfiguration } from "../src/agents/runner.ts";
import { randomBytes } from "node:crypto";

test("only complete lines become agent notes, and secrets are masked", () => {
  expect(readAgentNotes("one\ntwo")).toEqual({ notes: ["one"], consumed: 4 });
  expect(readAgentNotes("partial")).toEqual({ notes: [], consumed: 0 });
  expect(readAgentNotes("  a  \n\n b\n").notes).toEqual(["a", "b"]);
  expect(maskNote("token=abcd1234 ok", ["abcd1234", "ab"])).toBe("token=•••• ok");
});

test("notes arrive with heartbeats and reports, are masked, capped, and need a live lease", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".factory-notes-"));
  const path = join(dir, "factory.sqlite");
  const key = randomBytes(32);
  const jobs = new JobStore(path, { secretKey: key });
  const claims = new ClaimStore(path, { secretKey: key });
  const workers = new WorkerCredentialStore(path);
  const api = createWorkerApi({ claims, workers });

  try {
    const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: ["claude"] }).token);
    const { job } = jobs.createIdempotent(
      { repositoryId: "github:o/r", title: "T", description: "", provider: "claude", workerId: null, changeType: "feat" },
      randomUUID(),
      [{ name: "API_TOKEN", value: "hunter2-secret" }],
    );
    const lease = claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    const post = (action: "heartbeat" | "report", body: object) => api(action, new Request("https://f.example", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ attemptId: lease.attemptId, generation: lease.generation, ...body }),
    }));

    expect((await post("heartbeat", { notes: { worker: ["Started."], agent: ["Used hunter2-secret here."] } })).status).toBe(200);
    expect((await post("report", { state: "working", notes: { worker: ["Working."] } })).status).toBe(200);
    expect((await post("heartbeat", { notes: { worker: Array(11).fill("x") } })).status).toBe(400);

    const notes = jobs.notes(job.id);
    expect(notes.map((note) => [note.source, note.text])).toEqual([
      ["worker", "Started."],
      ["agent", "Used •••• here."],
      ["worker", "Working."],
    ]);
    expect(JSON.stringify(notes)).not.toContain("hunter2");

    for (let batch = 0; batch < 35; batch++) {
      await post("heartbeat", { notes: { worker: Array.from({ length: 10 }, (_, index) => `n${batch}-${index}`) } });
    }
    expect(jobs.notes(job.id, 1_000)).toHaveLength(300);
    expect(jobs.notes(job.id, 5).map((note) => note.text)).toEqual(["n34-5", "n34-6", "n34-7", "n34-8", "n34-9"]);

    const stale = await api("heartbeat", new Request("https://f.example", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ attemptId: lease.attemptId, generation: lease.generation + 1, notes: { worker: ["no"] } }),
    }));
    expect(stale.status).toBe(409);
  } finally {
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function workerFixture(root: string) {
  const jobId = randomUUID();
  const attemptId = randomUUID();
  const job = {
    id: jobId, repositoryId: "github:owner/repo", title: "Implement", description: "Changes",
    provider: "claude" as const, workerId: null, changeType: "feat" as const, state: "claimed" as const, version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const workspace = { path: join(root, "job"), branch: "feat/x", commit: "a".repeat(40) };
  const calls: { action: string; body: Record<string, any> }[] = [];
  const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const action = String(input).split("/").pop()!;
    const body = JSON.parse(String(init?.body));
    calls.push({ action, body });
    if (action === "claim") {
      return Response.json({ lease: { attemptId, generation: 1, expiresAt: Date.now() + 60_000, job }, serverNow: Date.now() });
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
    repositories: new Map([[job.repositoryId, { repositoryPath: "/repo", workspaceRoot: root, baseCommit: "a".repeat(40) }]]),
    runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
    supportedProviders: ["claude"],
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
  };

  return { options, calls, prompt: () => prompt, progressFile: () => progressFile };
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
    expect(f.progressFile()).toBe(join(root, "job.progress"));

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
