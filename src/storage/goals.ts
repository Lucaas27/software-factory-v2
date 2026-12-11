import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { goalPlan, type GoalPlan } from "../goals/plan.ts";
import { jobInput, jobState, type JobState } from "../jobs/model.ts";
import { openDatabase } from "./database.ts";

export const goalInput = z.object({
  repositoryId: z.string().uuid(),
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(20_000).default(""),
  provider: jobInput.shape.provider,
}).strict();

export type GoalState = "draft" | "approved" | "cancelled";

export type Goal = {
  id: string;
  repositoryId: string;
  title: string;
  description: string;
  provider: "claude" | "codex" | "copilot";
  state: GoalState;
  plannerJobId: string | null;
  createdAt: number;
  updatedAt: number;
};

export type StoredPlan = { id: number; jobId: string; generation: number; plan: GoalPlan; createdAt: number };

// Progress is derived from the goal and its jobs, never stored.
export type GoalProgress = "planning" | "plan_ready" | "plan_failed" | "running" | "needs_review" | "done" | "cancelled";

export type GoalSummary = Goal & {
  progress: GoalProgress;
  plannerState: JobState | null;
  jobs: { total: number; done: number; ready: number; failed: number };
};

export class GoalNotFoundError extends Error {
  constructor() {
    super("Goal not found");
    this.name = "GoalNotFoundError";
  }
}

const goalRow = z.object({
  id: z.string(),
  repository_id: z.string(),
  title: z.string(),
  description: z.string(),
  provider: jobInput.shape.provider,
  state: z.enum(["draft", "approved", "cancelled"]),
  planner_job_id: z.string().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});

function toGoal(value: unknown): Goal {
  const row = goalRow.parse(value);
  return {
    id: row.id,
    repositoryId: row.repository_id,
    title: row.title,
    description: row.description,
    provider: row.provider,
    state: row.state,
    plannerJobId: row.planner_job_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class GoalStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  /** Creates the goal and queues its planner job in one step. The planner only reads; it never delivers. */
  create(input: z.input<typeof goalInput>, now = Date.now()): Goal {
    const data = goalInput.parse(input);

    return this.transaction(() => {
      const id = randomUUID();
      const plannerJobId = this.insertPlannerJob(data, now);
      this.db.prepare(`
        INSERT INTO goals (id, repository_id, title, description, provider, state, planner_job_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?)
      `).run(id, data.repositoryId, data.title, data.description, data.provider, plannerJobId, now, now);

      return this.get(id)!;
    });
  }

  get(id: string): Goal | null {
    const row = this.db.prepare("SELECT * FROM goals WHERE id = ?").get(id);
    return row ? toGoal(row) : null;
  }

  /** The goal a planner job plans, if the job is one. */
  forPlannerJob(jobId: string): Goal | null {
    const row = this.db.prepare("SELECT * FROM goals WHERE planner_job_id = ?").get(jobId);
    return row ? toGoal(row) : null;
  }

  latestPlan(goalId: string): StoredPlan | null {
    const row = this.db.prepare(`
      SELECT id, job_id, generation, plan, created_at FROM goal_plans WHERE goal_id = ? ORDER BY id DESC LIMIT 1
    `).get(goalId);

    if (!row) {
      return null;
    }

    const value = z.object({
      id: z.number().int(), job_id: z.string(), generation: z.number().int(), plan: z.string(), created_at: z.number(),
    }).parse(row);
    return {
      id: value.id,
      jobId: value.job_id,
      generation: value.generation,
      plan: goalPlan.parse(JSON.parse(value.plan)),
      createdAt: value.created_at,
    };
  }

  list(input: { repositoryId?: string } = {}): GoalSummary[] {
    const repositoryId = input.repositoryId === undefined ? undefined : z.string().uuid().parse(input.repositoryId);
    const rows = this.db.prepare(`
      SELECT * FROM goals ${repositoryId ? "WHERE repository_id = ?" : ""} ORDER BY created_at DESC LIMIT 200
    `).all(...(repositoryId ? [repositoryId] : []));

    return rows.map((row) => this.summarize(toGoal(row)));
  }

  summary(id: string): GoalSummary | null {
    const goal = this.get(id);
    return goal ? this.summarize(goal) : null;
  }

  private summarize(goal: Goal): GoalSummary {
    const plannerRow = goal.plannerJobId
      ? this.db.prepare("SELECT state FROM jobs WHERE id = ?").get(goal.plannerJobId)
      : undefined;
    const plannerState = plannerRow ? jobState.parse(z.object({ state: z.string() }).parse(plannerRow).state) : null;
    const states = this.db.prepare("SELECT state FROM jobs WHERE goal_id = ?").all(goal.id)
      .map((row) => z.object({ state: z.string() }).parse(row).state);
    const jobs = {
      total: states.length,
      done: states.filter((state) => state === "done").length,
      ready: states.filter((state) => state === "ready").length,
      failed: states.filter((state) => ["failed", "stopped", "interrupted"].includes(state)).length,
    };
    const hasPlan = Boolean(this.db.prepare("SELECT 1 FROM goal_plans WHERE goal_id = ? LIMIT 1").get(goal.id));
    const progress: GoalProgress = goal.state === "cancelled"
      ? "cancelled"
      : goal.state === "approved"
        ? jobs.total > 0 && jobs.done === jobs.total ? "done" : jobs.ready > 0 ? "needs_review" : "running"
        : plannerState === "ready" && hasPlan
          ? "plan_ready"
          : plannerState && ["failed", "stopped", "interrupted"].includes(plannerState)
            ? "plan_failed"
            : "planning";

    return { ...goal, progress, plannerState, jobs };
  }

  private insertPlannerJob(goal: z.output<typeof goalInput>, now: number): string {
    const id = randomUUID();
    const createdAt = new Date(now).toISOString();
    this.db.prepare(`
      INSERT INTO jobs (id, repository_id, title, description, provider, worker_id, change_type, state, version,
        created_at, held)
      VALUES (?, ?, ?, ?, ?, NULL, 'chore', 'queued', 1, ?, 0)
    `).run(id, goal.repositoryId, `Plan: ${goal.title}`.slice(0, 300), goal.description, goal.provider, createdAt);
    this.db.prepare(`
      INSERT INTO job_events (job_id, sequence, type, data, created_at) VALUES (?, 1, 'created', 'null', ?)
    `).run(id, createdAt);
    return id;
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");

    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
