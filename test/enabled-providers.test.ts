import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

async function withFactory(run: (factory: ReturnType<typeof open>) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-enabled-"));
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
  const workers = new WorkerCredentialStore(path);
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const goals = new GoalStore(path);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    goals,
    isIdempotencyConflict: () => false,
  });
  const send = (action: Parameters<typeof admin>[0], method: string, url: string, body: unknown, id?: string) =>
    admin(
      action,
      new Request(`https://f.example${url}`, {
        method,
        headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
        body: JSON.stringify(body),
      }),
      id ? { id } : undefined,
    );
  // Only Claude is switched on.
  settings.update({ version: settings.get().version, maxConcurrent: 2, enabledProviders: ["claude"] });

  return {
    jobs,
    send,
    close: () => {
      goals.close();
      settings.close();
      repositories.close();
      workers.close();
      jobs.close();
    },
  };
}

const job = { repositoryId: randomUUID(), title: "T", description: "", workerId: null };

test("a switched-off agent is refused for new jobs, goals, imports and agent changes", () =>
  withFactory(async ({ jobs, send }) => {
    const refused = async (response: Response) => {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "provider_disabled" } });
    };

    await refused(await send("createJob", "POST", "/api/v1/jobs", { ...job, provider: "codex" }));
    await refused(
      await send("createGoal", "POST", "/api/v1/goals", {
        newProject: true,
        title: "G",
        description: "D",
        provider: "codex",
      }),
    );
    const existing = jobs.create({ ...job, provider: "claude" }).job;
    await refused(
      await send("setJobAgent", "PUT", `/api/v1/jobs/${existing.id}/agent`, { provider: "copilot" }, existing.id),
    );
    expect(jobs.get(existing.id)!.provider).toBe("claude");

    const allowed = await send(
      "setJobAgent",
      "PUT",
      `/api/v1/jobs/${existing.id}/agent`,
      { provider: "claude" },
      existing.id,
    );
    expect(allowed.status).toBe(204);
  }));

test("Codex and Copilot can be given a model and an effort", () =>
  withFactory(async ({ jobs }) => {
    const codex = jobs.create({ ...job, provider: "codex", model: "gpt-6.2-sol", effort: "high" }).job;
    const copilot = jobs.create({ ...job, provider: "copilot", model: "gpt-6-sol", effort: "max" }).job;

    expect(codex).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
    expect(copilot).toMatchObject({ model: "gpt-6-sol", effort: "max" });
    jobs.setAgent(codex.id, { provider: "codex", model: "gpt-6.2-astra" });
    expect(jobs.get(codex.id)).toMatchObject({ model: "gpt-6.2-astra" });
  }));
