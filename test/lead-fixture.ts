import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/storage/database.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { LeadStore } from "../src/storage/lead.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";

const cleanups: (() => void)[] = [];

/** Closes and removes everything the tests opened. */
export function cleanLead(): void {
  for (const clean of cleanups.splice(0).reverse()) {
    clean();
  }
}

/** A factory with one GitHub repository that merges by itself, and the lead on for it. */
export function openLead(options: { on?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-lead-"));
  const path = join(dir, "factory.sqlite");
  const clock = { now: Date.parse("2026-12-16T12:00:00Z") };
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const jobs = new JobStore(path);
  const goals = new GoalStore(path);
  const lead = new LeadStore(path, { now: () => clock.now });
  const db = openDatabase(path);
  settings.update({
    version: settings.get().version,
    maxConcurrent: 2,
    enabledProviders: ["claude"],
    deliveryMode: "auto_merge",
  });
  const repository = repositories.create({ provider: "github", owner: "acme", name: "shop", defaultBranch: "main" });

  if (options.on !== false) {
    lead.setRepository(repository.id, { enabled: true });
  }

  cleanups.push(() => {
    for (const store of [repositories, settings, jobs, goals, lead]) {
      store.close();
    }
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const job = (title = "Add a basket") =>
    jobs.create({
      repositoryId: repository.id,
      title,
      description: "Shoppers can keep things.",
      provider: "claude",
      workerId: null,
      changeType: "feat",
    }).job;

  /** Ends an attempt of the job in this state, as a worker would leave it. Returns its number. */
  const attempt = (id: string, state: string): number => {
    const generation = (jobs.latestAttempt(id)?.generation ?? 0) + 1;
    db.prepare(`
      INSERT INTO job_attempts (id, job_id, generation, worker_id, request_id, state, lease_expires_at, created_at,
        updated_at, delivery_mode) VALUES (?, ?, ?, 'worker', ?, ?, ?, ?, ?, 'auto_merge')
    `).run(
      randomUUID(),
      id,
      generation,
      randomUUID(),
      state === "stopped" ? "interrupted" : state,
      clock.now + 60_000,
      clock.now,
      clock.now,
    );
    db.prepare("UPDATE jobs SET state = ? WHERE id = ?").run(state, id);

    return generation;
  };
  /** A job in Review with its work delivered: by default an open pull request. */
  const delivered = (
    id: string,
    delivery: { status?: string; number?: number | null; headSha?: string; conflicting?: 0 | 1; closed?: 0 | 1 } = {},
  ): number => {
    const generation = attempt(id, "ready");
    db.prepare(`
      INSERT INTO job_deliveries (job_id, generation, status, branch, head_sha, pull_request_url, pull_request_number,
        detail, created_at, conflicting, closed) VALUES (?, ?, ?, 'factory/job', ?, ?, ?, 'Delivered', ?, ?, ?)
    `).run(
      id,
      generation,
      delivery.status ?? "pull_request_open",
      delivery.headSha ?? "a".repeat(40),
      delivery.number === null ? null : "https://github.com/acme/shop/pull/7",
      delivery.number === undefined ? 7 : delivery.number,
      clock.now,
      delivery.conflicting ?? 0,
      delivery.closed ?? 0,
    );

    return generation;
  };
  /** A job whose agent asks something and waits. */
  const asking = (id: string, question: string, secrets?: string[]): number => {
    const generation = attempt(id, "waiting");
    db.prepare(
      "INSERT INTO job_questions (job_id, generation, question, asked_at, secrets) VALUES (?, ?, ?, ?, ?)",
    ).run(id, generation, question, clock.now, secrets ? JSON.stringify(secrets) : null);

    return generation;
  };
  const goal = (title = "A shop") =>
    goals.create({ repositoryId: repository.id, title, description: "Sell things.", provider: "claude" });
  /** A goal whose planner has written this plan. */
  const planned = (plan: object = { summary: "One job.", jobs: [{ title: "Add a basket" }] }, title?: string) => {
    const created = goal(title);
    writePlan(created.id, plan);

    return created;
  };
  const writePlan = (goalId: string, plan: object) => {
    const planner = goals.get(goalId)!.plannerJobId!;
    const generation = attempt(planner, "ready");
    db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(planner);
    db.prepare("INSERT INTO goal_plans (goal_id, job_id, generation, plan, created_at) VALUES (?, ?, ?, ?, ?)").run(
      goalId,
      planner,
      generation,
      JSON.stringify(plan),
      clock.now,
    );
  };

  return {
    path,
    clock,
    db,
    repositories,
    settings,
    jobs,
    goals,
    lead,
    repository,
    job,
    attempt,
    delivered,
    asking,
    goal,
    planned,
    writePlan,
  };
}
