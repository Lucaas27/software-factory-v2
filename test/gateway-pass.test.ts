import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { attemptIdFrom, jobPass } from "../src/gateway/pass.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { ConnectionStore } from "../src/storage/connections.ts";
import { openDatabase } from "../src/storage/database.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const key = randomBytes(32);

function setup(options: { switchedOn?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-pass-"));
  const path = join(dir, "factory.sqlite");
  const clock = { now: Date.now() };
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path, { secretKey: key, now: () => clock.now, leaseMs: 60_000 });
  const connections = new ConnectionStore(path, { secretKey: key });
  const repositories = new RepositoryStore(path);
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);
  const goals = new GoalStore(path);
  const db = openDatabase(path);
  const app = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const { credential } = workers.redeemEnrollment(
    workers.issueEnrollment({ name: "w", providers: ["claude", "codex", "copilot"] }).token,
  );
  settings.update({ version: 1, maxConcurrent: 8, enabledProviders: ["claude", "codex", "copilot"] });
  const connection = connections.add({
    name: "supabase",
    url: `https://mcp.supabase.com/mcp?project_ref=${"a".repeat(20)}`,
    token: "sbp_token_value",
  });
  connections.saveTools(connection.id, [{ name: "list_tables", description: "", readOnly: true }]);

  if (options.switchedOn !== false) {
    connections.setForRepository(app.id, [{ connectionId: connection.id, tools: ["list_tables"] }]);
  }

  const job = (provider: "claude" | "codex" | "copilot" = "claude") =>
    jobs.create({ repositoryId: app.id, title: "Read the tables", description: "", provider, workerId: null }).job;

  return {
    path,
    clock,
    app,
    jobs,
    claims,
    connections,
    goals,
    db,
    job,
    claim: (requestId: string = randomUUID()) => claims.claimForCredential(credential, requestId)!,
    remove: () => {
      db.close();
      goals.close();
      settings.close();
      workers.close();
      repositories.close();
      connections.close();
      claims.close();
      jobs.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a pass names its attempt, and a changed one names nothing", () => {
  const attemptId = randomUUID();
  const pass = jobPass(key, attemptId);
  const changed = `${pass.slice(0, -1)}${pass.endsWith("A") ? "B" : "A"}`;

  expect(attemptIdFrom(key, pass)).toBe(attemptId);
  for (const bad of [changed, `${randomUUID()}.${pass.split(".")[1]}`, attemptId, "", `${pass}.x`]) {
    expect(attemptIdFrom(key, bad), bad).toBeNull();
  }
  expect(attemptIdFrom(randomBytes(32), pass)).toBeNull();
});

test.each(["codex", "copilot"] as const)("a %s job on a switched-on repository is given a pass too", (provider) => {
  const world = setup();

  try {
    world.job(provider);
    const lease = world.claim();

    expect(lease.mcp).toEqual({ pass: jobPass(key, lease.attemptId), servers: ["supabase"] });
  } finally {
    world.remove();
  }
});

test("a Claude job on a switched-on repository is given a pass, the same one if the claim is replayed", () => {
  const world = setup();

  try {
    world.job();
    const requestId = randomUUID();
    const lease = world.claim(requestId);

    expect(lease.mcp).toEqual({ pass: jobPass(key, lease.attemptId), servers: ["supabase"] });
    expect(world.claim(requestId).mcp).toEqual(lease.mcp);
  } finally {
    world.remove();
  }
});

test("planners, conflict fixes and switched-off repositories get no pass", () => {
  const world = setup();
  const off = setup({ switchedOn: false });

  try {
    const fix = world.job();
    world.db
      .prepare("INSERT INTO conflict_fixes (job_id, branch, pull_request_url, pull_request_number) VALUES (?, ?, ?, ?)")
      .run(fix.id, "feat/x", "https://github.com/acme/app/pull/1", 1);
    const fixLease = world.claim();
    expect(fixLease.conflict).toBeDefined();
    expect(fixLease.mcp).toBeUndefined();

    world.goals.create({ repositoryId: world.app.id, title: "Goal", description: "", provider: "claude" });
    const planner = world.claim();
    expect(planner.plan).toBeTruthy();
    expect(planner.mcp).toBeUndefined();

    off.job();
    expect(off.claim().mcp).toBeUndefined();
  } finally {
    world.remove();
    off.remove();
  }
});

test("a pass stops working when the job is stopped or its lease runs out", () => {
  const world = setup();

  try {
    const first = world.job();
    const stopped = world.claim();
    expect(world.connections.access(stopped.attemptId, world.clock.now)).toEqual({
      jobId: first.id,
      generation: 1,
      repositoryId: world.app.id,
    });
    world.jobs.transitionManually(first.id, world.jobs.get(first.id)!.version, "stopped");
    expect(world.connections.access(stopped.attemptId, world.clock.now)).toBeNull();

    world.job();
    const expired = world.claim();
    expect(world.connections.access(expired.attemptId, world.clock.now)).not.toBeNull();
    expect(world.connections.access(expired.attemptId, world.clock.now + 60_001)).toBeNull();
    expect(world.connections.access(randomUUID(), world.clock.now)).toBeNull();
  } finally {
    world.remove();
  }
});

test("a restarted gateway accepts the same pass", () => {
  const world = setup();

  try {
    world.job();
    const lease = world.claim();
    const restarted = new ConnectionStore(world.path, { secretKey: key });

    try {
      const attemptId = attemptIdFrom(key, lease.mcp!.pass)!;
      expect(restarted.access(attemptId, world.clock.now)?.repositoryId).toBe(world.app.id);
    } finally {
      restarted.close();
    }
  } finally {
    world.remove();
  }
});
