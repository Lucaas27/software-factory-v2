import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { AgentRun, RunnerConfiguration } from "../src/agents/runner.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore, NoOpenQuestionError } from "../src/storage/jobs.ts";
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

test("a question moves the job to waiting, an answer is delivered once with a heartbeat, and bad answers are refused", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".factory-questions-"));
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
    const post = async (action: "heartbeat" | "report", body: object) => {
      const response = await api(
        action,
        new Request("https://f.example", {
          method: "POST",
          headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
          body: JSON.stringify({ attemptId: lease.attemptId, generation: lease.generation, ...body }),
        }),
      );
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    expect(() => jobs.answer(job.id, "x")).toThrow(NoOpenQuestionError);
    expect((await post("report", { state: "working" })).status).toBe(200);
    expect((await post("report", { state: "verifying", question: "Which one?" })).status).toBe(400);
    expect((await post("report", { state: "waiting", question: "Which one?" })).status).toBe(200);
    expect(jobs.get(job.id)?.state).toBe("waiting");
    expect(jobs.question(job.id)).toMatchObject({ question: "Which one?", answer: null });
    expect((await post("heartbeat", {})).body.answer).toBeNull();

    expect(() => jobs.answer(job.id, "   ")).toThrow();
    expect(jobs.answer(job.id, "The first.")).toMatchObject({ answer: "The first." });
    expect(() => jobs.answer(job.id, "again")).toThrow(NoOpenQuestionError);
    expect((await post("heartbeat", {})).body.answer).toBe("The first.");

    expect((await post("report", { state: "working" })).status).toBe(200);
    expect((await post("heartbeat", {})).body.answer).toBeNull();
  } finally {
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function workerFixture(
  root: string,
  script: (config: RunnerConfiguration, prompt: string, call: number) => void,
  extra: { lease?: object; answered?: object } = {},
) {
  const jobId = randomUUID();
  const attemptId = randomUUID();
  const job = { ...jobInput, id: jobId, state: "claimed" as const, version: 1, createdAt: "2026-01-01T00:00:00.000Z" };
  const workspace = { path: join(root, "job"), branch: "feat/x", commit: "a".repeat(40) };
  const calls: { action: string; body: Record<string, any> }[] = [];
  let answer: string | null = null;
  const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const action = String(input).split("/").pop()!;
    const body = JSON.parse(String(init?.body));
    calls.push({ action, body });
    if (action === "claim") {
      return Response.json({
        lease: { attemptId, generation: 1, expiresAt: Date.now() + 3_000, job, ...extra.lease },
        serverNow: Date.now(),
      });
    }
    if (action === "heartbeat") {
      const given = answer === null ? {} : extra.answered;
      return Response.json({ expiresAt: Date.now() + 3_000, answer, ...given, serverNow: Date.now() });
    }
    if (body.question) answer = "Use the second option.";
    return Response.json({ job: { id: jobId, state: body.state } });
  });
  const sessions: (string | undefined)[] = [];
  const prompts: string[] = [];
  const start = vi.fn(
    async (
      config: RunnerConfiguration,
      prompt: string,
      _signal: AbortSignal,
      sessionId?: string,
    ): Promise<AgentRun> => {
      sessions.push(sessionId);
      prompts.push(prompt);
      script(config, prompt, sessions.length);
      return {
        completion: Promise.resolve({ sessionId: "11111111-1111-4111-8111-111111111111", stdout: "", stderr: "" }),
        stop: async () => {},
      };
    },
  );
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
    start,
    createWorkspace: async () => workspace,
    verify: async () => true,
    listCommits: async () => [],
    inspectRepositoryConfig: async () => [],
    safetyMarginMs: 100,
  };

  return { options, calls, sessions, prompts, start };
}

test("the worker waits for the answer and resumes the same agent session with it", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-question-"));

  try {
    const f = workerFixture(root, (config, _prompt, call) => {
      if (call === 1) appendFileSync(config.env.FACTORY_QUESTION_FILE!, "Which option should I use?\n");
    });
    await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });

    expect(f.start).toHaveBeenCalledTimes(2);
    expect(f.sessions).toEqual([undefined, "11111111-1111-4111-8111-111111111111"]);
    expect(f.prompts[0]).toContain("FACTORY_QUESTION_FILE");
    expect(f.prompts[1]).toContain("Use the second option.");

    const reports = f.calls.filter((call) => call.action === "report");
    expect(reports.map((call) => call.body.state)).toEqual(["working", "waiting", "working", "verifying", "ready"]);
    expect(reports[1].body.question).toBe("Which option should I use?");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the agent is told to ask about what people would notice, with answers to pick from, and to decide the rest", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-question-rule-"));

  try {
    const f = workerFixture(root, () => {});
    await executeOneJob(f.options);

    expect(f.prompts[0]).toContain("Never guess what the product should do");
    expect(f.prompts[0]).toContain("two or three answers to pick from");
    expect(f.prompts[0]).toContain("Do not ask about what you can find out yourself");
    // A fourth question fails the job, so the agent must know what to do instead.
    expect(f.prompts[0]).toContain("After three questions");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an agent that keeps asking is stopped after three questions", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-question-limit-"));

  try {
    const f = workerFixture(root, (config) => writeFileSync(config.env.FACTORY_QUESTION_FILE!, "Again?"));
    await expect(executeOneJob(f.options)).rejects.toThrow("more than 3 questions");
    expect(f.start).toHaveBeenCalledTimes(4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const registered = {
  repository: { provider: "github", owner: "o", name: "r", defaultBranch: "main" },
  environment: { API_URL: "https://api.example" },
  secretNames: ["API_URL"],
};

test("variables the agent asks for reach the same session once the person adds them", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-secret-request-"));

  try {
    const seen: (string | undefined)[] = [];
    const f = workerFixture(
      root,
      (config, _prompt, call) => {
        seen.push(config.env.SERVICE_KEY);
        if (call === 1) {
          writeFileSync(
            config.env.FACTORY_SECRETS_FILE!,
            "Please add these:\nI need a key.\nSERVICE_KEY: to call the service\nPATH: no\n",
          );
        }
      },
      {
        lease: registered,
        answered: {
          environment: { ...registered.environment, SERVICE_KEY: "added-later" },
          secretNames: ["API_URL", "SERVICE_KEY"],
        },
      },
    );
    await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });

    expect(f.prompts[0]).toContain("FACTORY_SECRETS_FILE");
    expect(f.prompts[0]).toContain("API_URL");
    expect(seen).toEqual([undefined, "added-later"]);
    expect(f.sessions[1]).toBe("11111111-1111-4111-8111-111111111111");

    const waiting = f.calls.find((call) => call.action === "report" && call.body.state === "waiting")!;
    expect(waiting.body.secretRequest).toEqual(["SERVICE_KEY"]);
    expect(waiting.body.question).toContain("`SERVICE_KEY`: to call the service");
    expect(waiting.body.question).not.toContain("PATH");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a job with no registered repository is not told it can ask for variables", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-secret-none-"));

  try {
    const f = workerFixture(root, (config) => expect(config.env.FACTORY_SECRETS_FILE).toBeUndefined());
    await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });
    expect(f.prompts[0]).not.toContain("FACTORY_SECRETS_FILE");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a job carries on when the answer leaves it with no kept secret", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-secret-unkept-"));
  const proxy = { pass: "attempt.proxy-signature", certificate: "CERTIFICATE\n" };

  try {
    const seen: (string | undefined)[] = [];
    const f = workerFixture(
      root,
      (config, _prompt, call) => {
        seen.push(config.env.HTTPS_PROXY);
        writeFileSync(config.env.FACTORY_PROGRESS_FILE!, `Run ${call}\n`);
        if (call === 1) writeFileSync(config.env.FACTORY_SECRETS_FILE!, "SERVICE_KEY: to call the service\n");
      },
      {
        lease: { ...registered, proxy },
        answered: { environment: { SERVICE_KEY: "added-later" }, secretNames: ["SERVICE_KEY"] },
      },
    );
    f.options.proxyUrl = "http://gateway:3101";

    await expect(executeOneJob(f.options)).resolves.toMatchObject({ status: "ready" });
    expect(seen).toEqual([expect.stringContaining(proxy.pass), undefined]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
