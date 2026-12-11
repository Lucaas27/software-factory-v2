import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { startAgent } from "../src/agents/runner.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AgentModelStore } from "../src/storage/agent-models.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const base = { repositoryId: "repo", title: "T", description: "", workerId: null };

async function withFactory(run: (factory: ReturnType<typeof open>) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-defaults-"));
  const factory = open(join(dir, "factory.sqlite"));

  try {
    await run(factory);
  } finally {
    factory.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function open(path: string) {
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const agentModels = new AgentModelStore(path);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    agentModels,
    isIdempotencyConflict: () => false,
  });
  const { credential } = workers.redeemEnrollment(
    workers.issueEnrollment({ name: "w", providers: ["claude", "codex"] }).token,
  );
  const claimed = (provider: "claude" | "codex") =>
    claims.claimForCredential(credential, randomUUID(), [provider])!.job;
  const save = (body: object) =>
    admin(
      "setModelDefault",
      new Request("https://f.example/api/v1/models", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  return {
    jobs,
    admin,
    agentModels,
    claimed,
    save,
    close: () => {
      agentModels.close();
      settings.close();
      repositories.close();
      workers.close();
      claims.close();
      jobs.close();
    },
  };
}

test("a job without its own choice runs with the saved default of its provider", () =>
  withFactory(async ({ jobs, claimed, save }) => {
    expect((await save({ provider: "claude", model: "opus", effort: "high" })).status).toBe(204);
    expect((await save({ provider: "codex", model: "gpt-6", effort: "low" })).status).toBe(204);
    jobs.create({ ...base, provider: "claude" });
    jobs.create({ ...base, provider: "codex" });

    expect(claimed("claude")).toMatchObject({ model: "opus", effort: "high" });
    expect(claimed("codex")).toMatchObject({ model: "gpt-6", effort: "low" });
  }));

test("a job's own choice wins, and a default effort is not forced onto a model it was not chosen for", () =>
  withFactory(async ({ jobs, claimed, save }) => {
    await save({ provider: "claude", model: "opus", effort: "high" });
    jobs.create({ ...base, provider: "claude", model: "haiku" });

    const job = claimed("claude");
    expect(job).toMatchObject({ model: "haiku" });
    expect(job).not.toHaveProperty("effort");
  }));

test("defaults can be read back and cleared, and bad values are refused", () =>
  withFactory(async ({ admin, save }) => {
    const read = async () => (await admin("listModels", new Request("https://f.example/api/v1/models"))).json();

    await save({ provider: "claude", model: "opus", effort: null });
    expect(await read()).toMatchObject({ defaults: { claude: { model: "opus", effort: null } } });

    await save({ provider: "claude", model: null, effort: null });
    expect(await read()).toMatchObject({ defaults: {} });

    expect((await save({ provider: "claude", model: "--help", effort: null })).status).toBe(400);
    expect((await save({ provider: "copilot", model: "x", effort: "high" })).status).toBe(204);
  }));

test("Codex is given the model and effort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-codex-"));
  const record = join(dir, "args.json");
  const executable = join(dir, "codex");
  writeFileSync(
    executable,
    `#!${process.execPath}
if (process.argv.includes("--help")) {
  console.log("--json --cd --approve-for-me --model --config resume");
} else {
  require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));
  console.log(JSON.stringify({ type: "thread.started", thread_id: "${randomUUID()}" }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}
`,
  );
  chmodSync(executable, 0o755);

  try {
    const run = await startAgent(
      {
        provider: "codex",
        executable,
        cwd: dir,
        env: {} as NodeJS.ProcessEnv,
        timeoutMs: 20_000,
        maxOutputBytes: 10_000,
        model: "gpt-6",
        effort: "low",
      },
      "Do it",
    );
    await run.completion;

    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual([
      "exec",
      "--json",
      "-C",
      dir,
      "--approve-for-me",
      "-c",
      "sandbox_workspace_write.network_access=true",
      "-c",
      'shell_environment_policy.exclude=["CODEX_API_KEY","OPENAI_API_KEY"]',
      "--model",
      "gpt-6",
      "--config",
      'model_reasoning_effort="low"',
      "-",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
