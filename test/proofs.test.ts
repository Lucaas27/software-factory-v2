import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { AgentRun, RunnerConfiguration } from "../src/agents/runner.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";

const jobInput = {
  repositoryId: "github:o/r",
  title: "T",
  description: "",
  provider: "claude" as const,
  workerId: null,
  changeType: "feat" as const,
};
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("data")]);

test("proof files are validated, stored per job, replaced by name, capped, and need a live lease", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".factory-proofs-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const api = createWorkerApi({ claims });

  try {
    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const { job } = jobs.create(jobInput);
    const lease = claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    const upload = async (name: string, kind: string, bytes: Buffer, token = credential) => {
      const response = await api(
        "proof",
        new Request("https://f.example", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            attemptId: lease.attemptId,
            generation: lease.generation,
            name,
            kind,
            data: bytes.toString("base64"),
          }),
        }),
      );
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };

    expect((await upload("shot.png", "image", png)).status).toBe(200);
    expect((await upload("bad.png", "image", Buffer.from("not an image"))).body.error.code).toBe("invalid_proof");
    expect((await upload("page.png", "image", Buffer.from("<html>"))).status).toBe(400);
    expect((await upload("../evil.txt", "text", Buffer.from("x"))).status).toBe(400);
    expect((await upload("big.txt", "text", Buffer.alloc(70_000, "a"))).status).toBe(400);
    expect((await upload("bin.txt", "text", Buffer.from([0xff, 0xfe, 0xfd]))).status).toBe(400);
    expect((await upload("out.txt", "text", Buffer.from("npm test passed"))).status).toBe(200);
    expect((await upload("out.txt", "text", Buffer.from("second run"))).status).toBe(200);
    expect((await upload("x.txt", "text", Buffer.from("y"), `worker_${"b".repeat(43)}`)).status).toBe(401);

    const proofs = jobs.proofs(job.id);
    expect(proofs.map((proof) => proof.name).sort()).toEqual(["out.txt", "shot.png"]);
    const text = proofs.find((proof) => proof.name === "out.txt")!;
    expect(Buffer.from(jobs.proof(job.id, text.id)!.bytes).toString()).toBe("second run");
    expect(jobs.proof(job.id, text.id)!.type).toBe("text/plain; charset=utf-8");
    expect(jobs.proof(randomUUID(), text.id)).toBeNull();

    for (let index = 0; index < 8; index++) {
      expect((await upload(`f${index}.txt`, "text", Buffer.from("ok"))).status).toBe(200);
    }
    expect((await upload("one-too-many.txt", "text", Buffer.from("no"))).body.error.code).toBe("proof_limit");

    claims.reportForCredential(credential, { attemptId: lease.attemptId, generation: lease.generation }, "failed");
    expect((await upload("late.txt", "text", Buffer.from("late"))).status).toBe(409);
  } finally {
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("proof files older than 7 days are not listed or served", () => {
  const dir = mkdtempSync(join(process.cwd(), ".factory-proofs-old-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);

  try {
    const { job } = jobs.create(jobInput);
    const db = (jobs as unknown as { db: import("node:sqlite").DatabaseSync }).db;
    db.prepare(`
      INSERT INTO job_proofs (id, job_id, generation, name, kind, type, size, content, created_at)
      VALUES (?, ?, 1, 'old.txt', 'text', 'text/plain', 3, ?, ?)
    `).run("11111111-1111-4111-8111-111111111111", job.id, Buffer.from("old"), Date.now() - 8 * 86_400_000);

    expect(jobs.proof(job.id, "11111111-1111-4111-8111-111111111111")).toBeNull();
    expect(jobs.proofs(job.id)).toEqual([]);
  } finally {
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function workerFixture(
  root: string,
  script: (config: RunnerConfiguration) => void,
  changeType: "feat" | "fix" | "chore" = "feat",
  extras: Record<string, unknown> = {},
) {
  const jobId = randomUUID();
  const attemptId = randomUUID();
  const job = {
    ...jobInput,
    changeType,
    id: jobId,
    state: "claimed" as const,
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const calls: { action: string; body: Record<string, any> }[] = [];
  const prompts: string[] = [];
  const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const action = String(input).split("/").pop()!;
    const body = JSON.parse(String(init?.body));
    calls.push({ action, body });
    if (action === "claim") {
      return Response.json({
        lease: { attemptId, generation: 1, expiresAt: Date.now() + 3_000, job, ...extras },
        serverNow: Date.now(),
      });
    }
    if (action === "heartbeat")
      return Response.json({ expiresAt: Date.now() + 3_000, answer: null, serverNow: Date.now() });
    if (action === "proof") return Response.json({ id: randomUUID() });
    return Response.json({ job: { id: jobId, state: body.state } });
  });
  const options: WorkerExecutionOptions = {
    apiUrl: "https://factory.example",
    credential: `worker_${"a".repeat(43)}`,
    repositories: new Map([
      [job.repositoryId, { repositoryPath: "/repo", workspaceRoot: root, baseCommit: "a".repeat(40) }],
    ]),
    runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
    supportedProviders: ["claude"],
    platform: "linux",
    fetch: fetchStub as typeof fetch,
    start: vi.fn(async (config: RunnerConfiguration, prompt: string): Promise<AgentRun> => {
      prompts.push(prompt);
      script(config);
      return { completion: Promise.resolve({ sessionId: randomUUID(), stdout: "", stderr: "" }), stop: async () => {} };
    }),
    createWorkspace: async () => ({ path: join(root, "job"), branch: "feat/x", commit: "a".repeat(40) }),
    verify: async () => true,
    listCommits: async () => [],
    inspectRepositoryConfig: async () => [],
    safetyMarginMs: 100,
  };

  return { options, calls, prompts };
}

test("the worker uploads proof files the agent saved, skips links and other files, and tells the agent where", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-proof-"));

  try {
    writeFileSync(join(root, "private.txt"), "private");
    const f = workerFixture(root, (config) => {
      const dir = config.env.FACTORY_PROOF_DIR!;
      writeFileSync(join(dir, "page.png"), png);
      writeFileSync(join(dir, "output.txt"), "all good");
      writeFileSync(join(dir, "script.sh"), "echo hi");
      symlinkSync(join(root, "private.txt"), join(dir, "link.txt"));
    });
    await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });

    const uploads = f.calls.filter((call) => call.action === "proof").map((call) => call.body);
    expect(uploads.map((upload) => upload.name)).toEqual(["output.txt", "page.png"]);
    expect(Buffer.from(uploads[0].data, "base64").toString()).toBe("all good");
    expect(uploads[1].kind).toBe("image");
    expect(JSON.stringify(f.calls)).not.toContain(Buffer.from("private").toString("base64"));
    expect(f.prompts[0]).toContain("FACTORY_PROOF_DIR");
    expect(f.prompts[0]).toContain("Prove each change");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the screenshots the agent saved are handed to delivery for the pull request", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-shots-"));

  try {
    const f = workerFixture(
      root,
      (config) => writeFileSync(join(config.env.FACTORY_PROOF_DIR!, "after-home.png"), png),
      "feat",
      {
        deliveryMode: "open_pr",
        repository: { provider: "github", owner: "acme", name: "app", defaultBranch: "main" },
      },
    );
    const deliver = vi.fn(async () => ({
      status: "pull_request_open" as const,
      branch: "feat/x",
      headSha: null,
      pullRequestUrl: "https://github.com/acme/app/pull/1",
      pullRequestNumber: 1,
      detail: "Pull request opened.",
    }));
    f.options.deliver = deliver;
    f.options.publish = { tokens: { github: "gh-token" } };
    for (const repository of f.options.repositories.values()) repository.hooksPath = join(root, "hooks");
    await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });

    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ screenshots: [{ name: "after-home.png", bytes: Buffer.from(png) }] }),
    );
    expect(f.prompts[0]).toContain("screenshots are required");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("feat and fix jobs get the matching pinned PStack playbook, other jobs do not", async () => {
  const roots: string[] = [];

  try {
    const prompts: Record<string, string> = {};

    for (const type of ["feat", "fix", "chore"] as const) {
      const root = mkdtempSync(join(tmpdir(), "factory-pstack-"));
      roots.push(root);
      const f = workerFixture(root, () => {}, type);
      await executeOneJob(f.options);
      prompts[type] = f.prompts[0];
    }

    expect(prompts.feat).toContain("## PStack feature playbook");
    expect(prompts.feat).toContain("### Feature");
    expect(prompts.feat).not.toContain("### Bug fix");
    expect(prompts.fix).toContain("## PStack bug-fix playbook");
    expect(prompts.fix).toContain("### Bug fix");
    expect(prompts.fix).toContain("The factory's own rules above win");
    expect(prompts.chore).not.toContain("PStack");
    expect(prompts.chore).toContain("Prove each change");
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});
