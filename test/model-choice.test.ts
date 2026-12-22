import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { listClaudeModels, listCodexModels, listCopilotModels } from "../src/agents/models.ts";
import { startAgent } from "../src/agents/runner.ts";
import { AgentModelStore } from "../src/storage/agent-models.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const base = { repositoryId: "github:owner/repo", title: "Job", description: "", workerId: null };
let directory = "";
let path = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "factory-models-"));
  path = join(directory, "factory.sqlite");
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

// A stand-in for the claude command: answers --help and the initialize request, and records its arguments.
function fakeClaude(body: string): string {
  const file = join(directory, "claude");
  writeFileSync(file, `#!${process.execPath}\n${body}`);
  chmodSync(file, 0o755);

  return file;
}

test("a job keeps its model and effort, and the worker's lease carries them", () => {
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);

  try {
    const created = jobs.create({ ...base, provider: "claude", model: "opus", effort: "high" }).job;
    expect(jobs.get(created.id)).toMatchObject({ model: "opus", effort: "high" });

    const plain = jobs.create({ ...base, provider: "claude" }).job;
    expect(jobs.get(plain.id)).not.toHaveProperty("model");

    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "worker", providers: ["claude"] }).token,
    );
    expect(claims.claimForCredential(credential, randomUUID(), ["claude"])?.job).toMatchObject({
      id: created.id,
      model: "opus",
      effort: "high",
    });
  } finally {
    claims.close();
    workers.close();
    jobs.close();
  }
});

test("a choice that could be read as an option is refused", () => {
  const jobs = new JobStore(path);

  try {
    expect(() => jobs.create({ ...base, provider: "claude", model: "--dangerously-skip-permissions" })).toThrow();
    expect(() => jobs.create({ ...base, provider: "claude", effort: "high; rm" })).toThrow();
    expect(() => jobs.create({ ...base, provider: "codex", model: "gpt 5" })).toThrow();
    expect(jobs.list({ limit: 10 }).jobs).toHaveLength(0);
  } finally {
    jobs.close();
  }
});

test("a goal's choice applies to its planner job and to the jobs of its plan", () => {
  const goals = new GoalStore(path);
  const jobs = new JobStore(path);

  try {
    const goal = goals.create({
      repositoryId: randomUUID(),
      title: "Goal",
      provider: "claude",
      model: "fable",
      effort: "max",
    });
    expect(jobs.get(goal.plannerJobId!)).toMatchObject({ model: "fable", effort: "max" });
  } finally {
    jobs.close();
    goals.close();
  }
});

test("models are read from Claude's answer and stored; unexpected entries are left out", async () => {
  const executable = fakeClaude(`
    process.stdin.once("data", () => {
      console.log("not json");
      console.log(JSON.stringify({ type: "control_response", response: { response: { models: [
        { value: "default", displayName: "Default", description: "Sonnet", supportedEffortLevels: ["low", "high"] },
        { value: "--bad", displayName: "Bad" },
        { value: "next", displayName: "Next" },
      ] } } }));
    });
  `);
  const models = await listClaudeModels({ executable, cwd: directory, env: {} as NodeJS.ProcessEnv });

  expect(models).toEqual([
    { value: "default", label: "Default", description: "Sonnet", efforts: ["low", "high"] },
    { value: "next", label: "Next", description: "", efforts: [] },
  ]);

  const store = new AgentModelStore(path);

  try {
    store.set("claude", models);
    store.set("claude", models);
    expect(store.list()).toEqual({ claude: models });
  } finally {
    store.close();
  }
});

test("a Claude model's label has its version, wherever Claude puts it", async () => {
  // Signed in with a token, Claude names the family and starts the description with the version.
  const executable = fakeClaude(`
    process.stdin.once("data", () => {
      console.log(JSON.stringify({ type: "control_response", response: { response: { models: [
        { value: "default", displayName: "Default (recommended)", description: "Sonnet 5.5 · Efficient for routine tasks" },
        { value: "opus", displayName: "Opus", description: "Opus 5.5 · Best for everyday, complex tasks" },
        { value: "haiku", displayName: "Haiku 5.5", description: "Fastest for quick answers" },
        { value: "fable", displayName: "Fable", description: "Fable for hard work · Slow" },
      ] } } }));
    });
  `);
  const models = await listClaudeModels({ executable, cwd: directory, env: {} as NodeJS.ProcessEnv });

  expect(models.map((model) => model.label)).toEqual(["Default (recommended)", "Opus 5.5", "Haiku 5.5", "Fable"]);
});

test("Codex's models and effort levels come from its app server", async () => {
  const executable = fakeClaude(`
    let text = "";
    process.stdin.on("data", (chunk) => {
      text += chunk;
      // The real server refuses model/list without a params object.
      if (text.includes('"model/list","params":{}')) {
        console.log(JSON.stringify({ id: 1, result: {} }));
        console.log(JSON.stringify({ id: 2, result: { data: [
          { id: "gpt-b", displayName: "GPT B", description: "Deep", isDefault: false, defaultReasoningEffort: "high",
            supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
          { id: "gpt-a", displayName: "GPT A", description: "Everyday", isDefault: true, defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] },
          { id: "old", displayName: "Old", hidden: true },
          { id: "--bad", displayName: "Bad" },
        ] } }));
      }
    });
  `);
  const models = await listCodexModels({ executable, cwd: directory, env: {} as NodeJS.ProcessEnv, timeoutMs: 3_000 });

  expect(models).toEqual([
    {
      value: "default",
      label: "Default",
      description: "GPT A · Everyday",
      efforts: ["low", "high"],
      defaultEffort: "low",
    },
    { value: "gpt-b", label: "GPT B", description: "Deep", efforts: ["high"], defaultEffort: "high" },
    { value: "gpt-a", label: "GPT A", description: "Everyday", efforts: ["low", "high"], defaultEffort: "low" },
  ]);
});

test("Copilot's models come from its own help, without signing in", async () => {
  const executable = fakeClaude(`
    console.log([
      "Configuration Settings:",
      "",
      "  \`logLevel\`: how much to log.",
      '    - "none"',
      "",
      "  \`model\`: AI model to use for Copilot CLI.",
      '    - "claude-x-1"',
      '    - "gpt-y"',
      "",
      "  \`contextTier\`: context window tier.",
      '    - "default"',
    ].join("\\n"));
  `);
  const models = await listCopilotModels({ executable, cwd: directory, env: {} as NodeJS.ProcessEnv });

  expect(models.map((model) => model.value)).toEqual(["default", "claude-x-1", "gpt-y"]);
  expect(models[1]!.efforts).toContain("high");

  const store = new AgentModelStore(path);

  try {
    store.set("copilot", models);
    expect(store.list()).toEqual({ copilot: models });
  } finally {
    store.close();
  }
});

test("a Claude that answers nothing is reported, not waited for", async () => {
  const executable = fakeClaude("setInterval(() => {}, 1000);");

  await expect(
    listClaudeModels({ executable, cwd: directory, env: {} as NodeJS.ProcessEnv, timeoutMs: 500 }),
  ).rejects.toThrow("did not list its models in time");
});

test("the chosen model and effort are passed to Claude", async () => {
  const record = join(directory, "args.json");
  const executable = fakeClaude(`
    if (process.argv.includes("--help")) {
      console.log("--print --output-format --resume --permission-mode --model --effort");
    } else {
      require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));
      console.log(JSON.stringify({ session_id: "${randomUUID()}", result: "done", is_error: false }));
    }
  `);
  const run = await startAgent(
    {
      provider: "claude",
      executable,
      cwd: directory,
      env: {} as NodeJS.ProcessEnv,
      timeoutMs: 20_000,
      maxOutputBytes: 10_000,
      model: "opus",
      effort: "high",
    },
    "Do it",
  );
  await run.completion;

  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual([
    "--print",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "auto",
    "--model",
    "opus",
    "--effort",
    "high",
  ]);
});
