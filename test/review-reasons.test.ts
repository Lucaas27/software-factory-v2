import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { AgentRun, RunnerConfiguration } from "../src/agents/runner.ts";
import { joinReview, reviewReasons, splitReview } from "../src/jobs/review.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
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

test("review reasons describe the delivery, doubts, questions and missing proof in plain words", () => {
  expect(
    reviewReasons({
      delivery: { status: "not_merged", detail: "Pull request opened, not merged: required checks failed." },
      unsure: "I could not run the mobile layout.",
      questionsAsked: 2,
      proofs: 0,
      sentBack: 1,
    }).map((reason) => [reason.kind, reason.tone, reason.title]),
  ).toEqual([
    ["not_merged", "attention", "Checks did not pass"],
    ["agent_unsure", "attention", "Agent unsure"],
    ["asked_questions", "info", "Asked 2 questions"],
    ["no_proof", "attention", "No proof attached"],
    ["sent_back_before", "info", "Sent back once before"],
  ]);
  expect(
    reviewReasons({
      delivery: { status: "not_merged", detail: "Pull request opened, not merged: merge conflict." },
      unsure: null,
      questionsAsked: 0,
      proofs: 1,
      sentBack: 0,
    }).map((reason) => reason.title),
  ).toEqual(["Merge conflict"]);
  expect(
    reviewReasons({ delivery: null, unsure: null, questionsAsked: 0, proofs: 2, sentBack: 0 }).map(
      (reason) => reason.kind,
    ),
  ).toEqual(["manual_delivery"]);
});

test("what could not be checked here is shown apart from a doubt", () => {
  const both = joinReview("I guessed the colour.", "No real iPhone here.", 4_000)!;
  expect(splitReview(both)).toEqual({ doubt: "I guessed the colour.", unchecked: "No real iPhone here." });
  expect(splitReview(joinReview(undefined, "No real iPhone here.", 4_000)!)).toEqual({
    doubt: null,
    unchecked: "No real iPhone here.",
  });
  // Notes from before the two were told apart are all doubts.
  expect(splitReview("Old note")).toEqual({ doubt: "Old note", unchecked: null });
  expect(joinReview(undefined, undefined, 4_000)).toBeUndefined();

  const long = joinReview("d".repeat(5_000), "No real iPhone here.", 4_000)!;
  expect(long.length).toBeLessThanOrEqual(4_000);
  expect(splitReview(long).doubt).toMatch(/^d+$/);

  expect(
    reviewReasons({ delivery: null, unsure: both, questionsAsked: 0, proofs: 1, sentBack: 0 }).map((reason) => [
      reason.kind,
      reason.tone,
      reason.detail,
    ]),
  ).toEqual([
    ["manual_delivery", "info", expect.any(String)],
    ["agent_unsure", "attention", "I guessed the colour."],
    ["not_checked", "info", "No real iPhone here."],
  ]);
});

test("an agent's doubts reach the Review Queue and a send-back carries feedback to the next attempt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-review-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const workerApi = createWorkerApi({ claims });
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    isIdempotencyConflict: () => false,
  });

  try {
    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const { job } = jobs.create(jobInput);
    const lease = claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    expect(lease.feedback).toBeNull();
    const report = (body: object) =>
      workerApi(
        "report",
        new Request("https://f.example", {
          method: "POST",
          headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
          body: JSON.stringify({ attemptId: lease.attemptId, generation: lease.generation, ...body }),
        }),
      );

    expect((await report({ state: "working", review: "Too early" })).status).toBe(400);
    expect((await report({ state: "working" })).status).toBe(200);
    expect((await report({ state: "verifying" })).status).toBe(200);
    expect((await report({ state: "ready", review: "I guessed the colour." })).status).toBe(200);

    const reviewed = await admin("getJobReview", new Request(`https://f.example/api/v1/jobs/${job.id}/review`), {
      id: job.id,
    });
    const { review } = (await reviewed.json()) as { review: { reasons: { kind: string; detail: string | null }[] } };
    expect(review.reasons.map((reason) => reason.kind)).toEqual(["manual_delivery", "agent_unsure", "no_proof"]);
    expect(review.reasons[1].detail).toBe("I guessed the colour.");

    const current = jobs.get(job.id)!;
    const sendBack = (body: object) =>
      admin(
        "sendBackJob",
        new Request(`https://f.example/api/v1/jobs/${job.id}/rework`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        { id: job.id },
      );

    expect((await sendBack({ version: current.version, feedback: "   " })).status).toBe(400);
    expect((await sendBack({ version: current.version + 5, feedback: "Use blue." })).status).toBe(409);
    expect((await sendBack({ version: current.version, feedback: "Use blue." })).status).toBe(200);
    expect(jobs.get(job.id)?.state).toBe("queued");
    expect((await sendBack({ version: current.version + 1, feedback: "Again" })).status).toBe(409);

    const next = claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    expect(next.generation).toBe(2);
    expect(next.feedback).toBe("Use blue.");
  } finally {
    settings.close();
    repositories.close();
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the worker passes feedback to the agent and sends back what the agent was unsure about", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-review-worker-"));
  const jobId = randomUUID();
  const job = { ...jobInput, id: jobId, state: "claimed" as const, version: 1, createdAt: "2026-01-01T00:00:00.000Z" };
  const calls: { action: string; body: Record<string, unknown> }[] = [];
  const prompts: string[] = [];

  try {
    const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const action = String(input).split("/").pop()!;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ action, body });
      if (action === "claim") {
        return Response.json({
          lease: { attemptId: randomUUID(), generation: 2, expiresAt: Date.now() + 3_000, job, feedback: "Use blue." },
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
      start: async (config: RunnerConfiguration, prompt: string): Promise<AgentRun> => {
        prompts.push(prompt);
        writeFileSync(config.env.FACTORY_REVIEW_FILE!, "  I could not check dark mode.\n");
        return {
          completion: Promise.resolve({ sessionId: "11111111-1111-4111-8111-111111111111", stdout: "", stderr: "" }),
          stop: async () => {},
        };
      },
      createWorkspace: async () => ({ path: join(root, "job"), branch: "feat/x", commit: "a".repeat(40) }),
      verify: async () => true,
      listCommits: async () => [],
      inspectRepositoryConfig: async () => [],
      safetyMarginMs: 100,
    };

    await expect(executeOneJob(options)).resolves.toMatchObject({ status: "ready" });
    expect(prompts[0]).toContain("FACTORY_REVIEW_FILE");
    expect(prompts[0]).toContain("sent it back with this feedback");
    expect(prompts[0]).toContain("Use blue.");
    const final = calls.filter((call) => call.action === "report").at(-1)!;
    expect(final.body).toMatchObject({ state: "ready", review: "I could not check dark mode." });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  { file: "FACTORY_REVIEW_FILE", merges: false },
  { file: "FACTORY_UNCHECKED_FILE", merges: true },
])("what the agent writes to $file leaves the work to merge by itself: $merges", async ({ file, merges }) => {
  const root = mkdtempSync(join(tmpdir(), "factory-review-worker-"));
  const jobId = randomUUID();
  const job = { ...jobInput, id: jobId, state: "claimed" as const, version: 1, createdAt: "2026-01-01T00:00:00.000Z" };
  const calls: { action: string; body: Record<string, unknown> }[] = [];
  const prompts: string[] = [];

  try {
    const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const action = String(input).split("/").pop()!;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ action, body });
      if (action === "claim") {
        return Response.json({
          lease: {
            attemptId: randomUUID(),
            generation: 2,
            expiresAt: Date.now() + 3_000,
            job,
            deliveryMode: "auto_merge",
            repository: { provider: "github", owner: "acme", name: "app", defaultBranch: "main" },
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
        [
          job.repositoryId,
          { repositoryPath: "/repo", workspaceRoot: root, baseCommit: "a".repeat(40), hooksPath: join(root, "hooks") },
        ],
      ]),
      runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
      supportedProviders: ["claude"],
      platform: "linux",
      fetch: fetchStub as typeof fetch,
      start: async (config: RunnerConfiguration, prompt: string): Promise<AgentRun> => {
        prompts.push(prompt);
        writeFileSync(config.env[file]!, "  I could not check dark mode.\n");
        return {
          completion: Promise.resolve({ sessionId: "11111111-1111-4111-8111-111111111111", stdout: "", stderr: "" }),
          stop: async () => {},
        };
      },
      createWorkspace: async () => ({ path: join(root, "job"), branch: "feat/x", commit: "a".repeat(40) }),
      verify: async () => true,
      listCommits: async () => [],
      inspectRepositoryConfig: async () => [],
      safetyMarginMs: 100,
      publish: { tokens: { github: "gh-token" } },
      deliver: async () => ({
        status: "pull_request_open",
        mergeWhenGreen: true,
        branch: "feat/x",
        headSha: "c".repeat(40),
        pullRequestUrl: "https://github.com/acme/app/pull/1",
        pullRequestNumber: 1,
        detail: "Pull request opened. It merges by itself once its checks pass.",
      }),
    };

    await expect(executeOneJob(options)).resolves.toMatchObject({ status: "ready" });
    const final = calls.filter((call) => call.action === "report").at(-1)!;
    expect(prompts[0]).toContain(file);
    expect(final.body.review).toContain("I could not check dark mode.");

    if (merges) {
      expect(final.body.delivery).toMatchObject({ status: "pull_request_open", mergeWhenGreen: true });
    } else {
      expect(final.body.delivery).toMatchObject({
        status: "pull_request_open",
        detail: "Pull request opened. It was not merged by itself because the agent was unsure; check it.",
      });
      expect(final.body.delivery).not.toHaveProperty("mergeWhenGreen");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
