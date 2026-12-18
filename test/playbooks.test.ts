import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { AgentRun } from "../src/agents/runner.ts";
import { readBuiltInPlaybooks, readDesignPlaybook } from "../src/playbook/files.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob } from "../src/workers/execution.ts";

test("the built-in playbooks are read from the playbook folder", async () => {
  const playbooks = await readBuiltInPlaybooks(join(process.cwd(), "playbook"));
  expect(playbooks.map((entry) => entry.id)).toEqual(["factory", "design", "app", "pstack-feat", "pstack-fix"]);
  expect(playbooks[1]).toMatchObject({
    title: "Design playbook",
    appliesTo: "the planner, when it designs a product",
    source: null,
  });
  expect(playbooks.every((entry) => entry.content.length > 100)).toBe(true);
  expect(playbooks[3].source).toContain("pstack");
  expect((await readBuiltInPlaybooks(join(tmpdir(), "missing-playbooks")))[0].content).toBe("");
});

test("the design playbook holds the house style, the hard rules, the checklist and the self-review", async () => {
  const design = await readDesignPlaybook(join(process.cwd(), "playbook"));
  for (const rule of [
    "44-point",
    "safe area",
    "dynamic type",
    "dark mode",
    "Material",
    "5 to 7 screens",
    "390×844",
    "375×667",
    "three rounds",
    "thumb",
    "one primary action",
    "contrast",
  ]) {
    expect(design).toContain(rule);
  }
  expect(design).toContain(
    'factory-screenshot "$FACTORY_DESIGN_DIR/home.html" "$FACTORY_DESIGN_DIR/shots/home.png" --size 390x844 --scale 1',
  );
  expect(design).toContain("--size 375x667 --scale 1");
  expect(design).toContain("512 KB");
  expect(await readDesignPlaybook(join(tmpdir(), "missing-playbooks"))).toBe("");
});

test("the factory playbook tells jobs to build to the approved design", async () => {
  const [factory] = await readBuiltInPlaybooks(join(process.cwd(), "playbook"));
  expect(factory.content).toContain("When the repository has `design/`, build screens to it");
  expect(factory.content).toContain("(`after-home.png`), so they can be set beside `design/shots/home.png`");
});

test("no built-in playbook names a model, an editor or a tool only one agent has", async () => {
  const playbooks = await readBuiltInPlaybooks(join(process.cwd(), "playbook"));
  const named = /cursor|claude|anthropic|opus|sonnet|haiku|codex|copilot|openai|gpt|gemini|subagent|\/loop|skill/i;

  for (const entry of playbooks) {
    expect(entry.content.match(named)?.[0], `${entry.id} names ${entry.content.match(named)?.[0]}`).toBeUndefined();
  }
});

test("a repository playbook is saved through the API and reaches the agent's prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-playbooks-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    isIdempotencyConflict: () => false,
    builtInPlaybooks: async () => [
      { id: "factory", title: "Factory playbook", appliesTo: "every job", content: "x", source: null },
    ],
  });
  const put = (body: object) =>
    admin(
      "putRepository",
      new Request("https://f.example/api/v1/repositories/github/acme/app", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ defaultBranch: "main", ...body }),
      }),
      { provider: "github", owner: "acme", name: "app" },
    );

  try {
    const listed = await admin("listPlaybooks", new Request("https://f.example/api/v1/playbooks"));
    expect(((await listed.json()) as { playbooks: { id: string }[] }).playbooks[0].id).toBe("factory");
    expect((await put({ playbook: "x".repeat(20_001) })).status).toBe(400);
    const saved = await put({ playbook: "  Run npm run dev on port 3000.  " });
    const { repository } = (await saved.json()) as { repository: { id: string; playbook: string } };
    expect(repository.playbook).toBe("Run npm run dev on port 3000.");

    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const { job } = jobs.create({
      repositoryId: repository.id,
      title: "T",
      description: "",
      provider: "claude",
      workerId: null,
      changeType: "feat",
    });
    const lease = claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    expect(lease.repository?.playbook).toBe("Run npm run dev on port 3000.");

    const prompts: string[] = [];
    await executeOneJob({
      apiUrl: "https://factory.example",
      credential: `worker_${"a".repeat(43)}`,
      repositories: new Map([
        [repository.id, { repositoryPath: "/repo", workspaceRoot: dir, baseCommit: "a".repeat(40) }],
      ]),
      runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
      supportedProviders: ["claude"],
      platform: "linux",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const action = String(input).split("/").pop()!;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (action === "claim") {
          return Response.json({ lease: { ...lease, job: { ...job, state: "claimed" } }, serverNow: Date.now() });
        }
        if (action === "heartbeat")
          return Response.json({ expiresAt: Date.now() + 3_000, answer: null, serverNow: Date.now() });
        return Response.json({ job: { id: job.id, state: body.state } });
      }) as typeof fetch,
      start: async (_config, prompt): Promise<AgentRun> => {
        prompts.push(prompt);
        return {
          completion: Promise.resolve({ sessionId: "11111111-1111-4111-8111-111111111111", stdout: "", stderr: "" }),
          stop: async () => {},
        };
      },
      createWorkspace: async () => ({ path: join(dir, "job"), branch: "feat/x", commit: "a".repeat(40) }),
      verify: async () => true,
      listCommits: async () => [],
      inspectRepositoryConfig: async () => [],
      safetyMarginMs: 100,
    });
    expect(prompts[0]).toContain("## Instructions for this repository\n\nRun npm run dev on port 3000.");
  } finally {
    settings.close();
    repositories.close();
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
