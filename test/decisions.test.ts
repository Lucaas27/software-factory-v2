import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import type { AgentRun } from "../src/agents/runner.ts";
import { decisionFile, type KnowledgeEntry, knowledgeText, maxKnowledgeBytes } from "../src/knowledge/decisions.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { DecisionStore, recordAgentDecisions, repositoryKnowledge } from "../src/storage/decisions.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob, type WorkerExecutionOptions } from "../src/workers/execution.ts";

const entry = (title: string, size = 10): KnowledgeEntry => ({
  kind: "decision",
  title,
  context: "",
  decision: "x".repeat(size),
  consequences: "",
  createdAt: Date.UTC(2026, 11, 11),
});

test("agents read whole entries, newest first, up to 24 KB", () => {
  expect(knowledgeText([])).toBe("");
  const text = knowledgeText([entry("New"), entry("Big", 30_000), entry("Old")]);
  expect(text).toContain("## Decision (2026-12-11): New");
  expect(text).not.toContain("Big");
  expect(text).toContain("Old");
  const many = knowledgeText(Array.from({ length: 100 }, (_, index) => entry(`E${index}`, 1_000)));
  expect(new TextEncoder().encode(many).byteLength).toBeLessThanOrEqual(maxKnowledgeBytes);
  expect(
    decisionFile({ title: "Use Zod / for inputs!", context: "", decision: "d", consequences: "" }, 0, "j").name,
  ).toBe("1970-01-01-use-zod-for-inputs.md");
});

test("people add, list and archive entries; agents' decisions arrive with a ready report and reach the next lease", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-decisions-"));
  const path = join(dir, "factory.sqlite");
  const stores = {
    jobs: new JobStore(path, { secretKey: Buffer.alloc(32, 7) }),
    claims: new ClaimStore(path, { secretKey: Buffer.alloc(32, 7) }),
    workers: new WorkerCredentialStore(path),
    repositories: new RepositoryStore(path),
    settings: new SettingsStore(path),
    audit: new AuditStore(path),
    decisions: new DecisionStore(path),
  };
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    ...stores,
    isIdempotencyConflict: () => false,
  });
  const repository = stores.repositories.ensure({
    provider: "github",
    owner: "acme",
    name: "app",
    defaultBranch: "main",
  });
  const post = (body: object) =>
    admin(
      "createDecision",
      new Request("https://f.example/api/v1/decisions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  try {
    expect((await post({ repositoryId: randomUUID(), kind: "note", title: "x", decision: "y" })).status).toBe(404);
    expect((await post({ repositoryId: repository.id, kind: "note", title: "", decision: "y" })).status).toBe(400);
    const created = await post({
      repositoryId: repository.id,
      kind: "note",
      title: "Run it",
      decision: "npm run local",
    });
    expect(created.status).toBe(201);
    const { decision: note } = (await created.json()) as { decision: { id: number } };

    const { credential } = stores.workers.redeemEnrollment(
      stores.workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const { job } = stores.jobs.create({
      repositoryId: repository.id,
      title: "T",
      description: "",
      provider: "claude",
      workerId: null,
      changeType: "feat",
    });
    stores.jobs.setEnvironment(job.id, [{ name: "API_KEY", value: "sekret-value-1" }]);
    const lease = stores.claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    expect(lease.repository?.knowledge).toContain("## Note: Run it\n\nnpm run local");
    const ref = { attemptId: lease.attemptId, generation: lease.generation };
    const decisions = [
      { title: "Use Zod", context: "Inputs", decision: "Parse with sekret-value-1", consequences: "" },
    ];
    stores.claims.reportForCredential(credential, ref, "working");
    expect(() =>
      stores.claims.reportForCredential(
        credential,
        ref,
        "verifying",
        undefined,
        {},
        undefined,
        undefined,
        undefined,
        decisions,
      ),
    ).toThrow();
    stores.claims.reportForCredential(credential, ref, "verifying");
    stores.claims.reportForCredential(
      credential,
      ref,
      "ready",
      undefined,
      {},
      undefined,
      undefined,
      undefined,
      decisions,
    );

    const listed = await admin(
      "listDecisions",
      new Request(`https://f.example/api/v1/decisions?repositoryId=${repository.id}`),
    );
    const { decisions: entries } = (await listed.json()) as {
      decisions: { id: number; title: string; author: string; jobId: string | null; decision: string }[];
    };
    expect(entries.map((item) => [item.title, item.author])).toEqual([
      ["Use Zod", "agent"],
      ["Run it", "you"],
    ]);
    expect(entries[0].jobId).toBe(job.id);
    expect(entries[0].decision).not.toContain("sekret-value-1");

    const archived = await admin(
      "archiveDecision",
      new Request(`https://f.example/api/v1/decisions/${note.id}/archive`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: true }),
      }),
      { id: String(note.id) },
    );
    expect(archived.status).toBe(200);
    const after = await admin("listDecisions", new Request("https://f.example/api/v1/decisions?archived=true"));
    expect(((await after.json()) as { decisions: { title: string }[] }).decisions.map((item) => item.title)).toEqual([
      "Run it",
    ]);

    stores.jobs.create({
      repositoryId: repository.id,
      title: "T2",
      description: "",
      provider: "claude",
      workerId: null,
      changeType: "feat",
    });
    const next = stores.claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    expect(next.repository?.knowledge).toContain("Decision: Parse with");
    expect(next.repository?.knowledge).not.toContain("Run it");
    expect(stores.audit.timeline({}).map((item) => item.summary)).toEqual(
      expect.arrayContaining(["Added a note: Run it", "Archived: Run it"]),
    );
  } finally {
    Object.values(stores).forEach((store) => store.close());
    rmSync(dir, { recursive: true, force: true });
  }
});

function worker(
  root: string,
  write: (file: string, env: Record<string, string | undefined>) => void,
  extra: Record<string, unknown> = {},
) {
  const jobId = randomUUID();
  const job = {
    repositoryId: "repo-1",
    title: "T",
    description: "",
    provider: "claude" as const,
    workerId: null,
    changeType: "feat" as const,
    id: jobId,
    state: "claimed" as const,
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const calls: { action: string; body: Record<string, unknown> }[] = [];
  const prompts: string[] = [];
  const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const action = String(input).split("/").pop()!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ action, body });
    if (action === "claim") {
      return Response.json({
        lease: {
          attemptId: randomUUID(),
          generation: 1,
          expiresAt: Date.now() + 3_000,
          job,
          repository: {
            provider: "github",
            owner: "acme",
            name: "app",
            defaultBranch: "main",
            knowledge: "## Note: Use pnpm",
          },
          ...extra,
        },
        serverNow: Date.now(),
      });
    }
    if (action === "heartbeat")
      return Response.json({ expiresAt: Date.now() + 3_000, answer: null, serverNow: Date.now() });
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
    start: async (config, prompt): Promise<AgentRun> => {
      prompts.push(prompt);
      write(config.env.FACTORY_DECISIONS_FILE!, config.env);
      return {
        completion: Promise.resolve({ sessionId: "11111111-1111-4111-8111-111111111111", stdout: "", stderr: "" }),
        stop: async () => {},
      };
    },
    createWorkspace: async () => {
      mkdirSync(join(root, "job"), { recursive: true });
      return { path: join(root, "job"), branch: "feat/x", commit: "a".repeat(40) };
    },
    verify: async () => true,
    listCommits: async () => [],
    inspectRepositoryConfig: async () => [],
    safetyMarginMs: 100,
  };
  return { options, calls, prompts };
}

test("the worker reads decisions back, reports them and adds them to the branch", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-decisions-worker-"));

  try {
    const decision = { title: "Use pnpm workspaces", context: "Two packages", decision: "Use pnpm", consequences: "" };
    const f = worker(root, (file) => writeFileSync(file, JSON.stringify([decision])));
    await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });
    expect(f.prompts[0]).toContain("## Decisions and notes for this repository\n\n## Note: Use pnpm");
    expect(f.prompts[0]).toContain("FACTORY_DECISIONS_FILE");
    const ready = f.calls.find((call) => call.action === "report" && call.body.state === "ready")!;
    expect(ready.body.decisions).toEqual([decision]);
    const files = readdirSync(join(root, "job", ".factory", "decisions"));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}-use-pnpm-workspaces\.md$/);
    // Dated by the calendar, not by the timer that counts from when the worker started (which read 1970-01-01).
    expect(files[0]!.slice(0, 10)).toBe(new Date().toISOString().slice(0, 10));
    expect(readFileSync(join(root, "job", ".factory", "decisions", files[0]), "utf8")).toContain(
      "## Decision\n\nUse pnpm",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an invalid decisions file is ignored and a linked folder is never written through", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-decisions-bad-"));

  try {
    const bad = worker(root, (file) => writeFileSync(file, "{not json"));
    await expect(executeOneJob(bad.options)).resolves.toMatchObject({ status: "ready" });
    expect(bad.calls.find((call) => call.body.state === "ready")?.body.decisions).toBeUndefined();

    rmSync(join(root, "job"), { recursive: true, force: true });
    const outside = join(root, "outside");
    mkdirSync(outside);
    const linked = worker(root, (file) => {
      mkdirSync(join(root, "job", ".factory"), { recursive: true });
      symlinkSync(outside, join(root, "job", ".factory", "decisions"));
      writeFileSync(file, JSON.stringify([{ title: "A", decision: "B" }]));
    });
    await expect(executeOneJob(linked.options)).resolves.toMatchObject({ status: "ready" });
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(root, "job", ".factory", "decisions"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the planner reads the entries and records the choices its plan relies on", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-decisions-planner-"));

  try {
    const decision = { title: "Store scores in SQLite", context: "", decision: "Use SQLite", consequences: "" };
    const plan = {
      summary: "One job.",
      jobs: [
        { title: "Add scores", description: "d", changeType: "feat", acceptanceCriteria: ["works"], dependsOn: [] },
      ],
    };
    const f = worker(
      root,
      (file, env) => {
        writeFileSync(env.FACTORY_PLAN_FILE!, JSON.stringify(plan));
        writeFileSync(file, JSON.stringify([decision]));
      },
      { plan: { goalId: randomUUID(), title: "Scores", description: "" } },
    );

    await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });
    expect(f.prompts[0]).toContain("## Note: Use pnpm");
    expect(f.prompts[0]).toContain("FACTORY_DECISIONS_FILE");
    expect(f.calls.find((call) => call.body.state === "ready")?.body.decisions).toEqual([decision]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the job's progress says the agent was given the Reference page", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-decisions-note-"));

  try {
    const f = worker(root, () => {});
    await executeOneJob(f.options);
    const notes = f.calls.flatMap((call) => (call.body.notes as { worker?: string[] } | undefined)?.worker ?? []);
    expect(notes).toContain("Gave the agent the decisions and notes from the Reference page.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Planning a goal again must not leave two versions of one choice for later jobs to follow.
test("a newer agent decision replaces an agent's older one with the same title, never a person's", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-decisions-replace-"));
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const decisions = new DecisionStore(path);
  const jobs = new JobStore(path);
  const db = new DatabaseSync(path);

  try {
    const repository = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
    const { job } = jobs.create({
      repositoryId: repository.id,
      title: "T",
      description: "",
      provider: "claude",
      workerId: null,
      changeType: "feat",
    });
    decisions.add({ repositoryId: repository.id, kind: "decision", title: "Database", decision: "Mine" });
    recordAgentDecisions(db, job, [{ title: "Database", decision: "Old" }], 1);
    recordAgentDecisions(db, job, [{ title: "database", decision: "New" }], 2);

    const text = repositoryKnowledge(db, repository.id);
    expect(text).toContain("Decision: New");
    expect(text).toContain("Decision: Mine");
    expect(text).not.toContain("Decision: Old");
  } finally {
    [db, jobs, decisions, repositories].forEach((store) => store.close());
    rmSync(dir, { recursive: true, force: true });
  }
});
