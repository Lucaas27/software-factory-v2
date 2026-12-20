import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { NEW_PROJECT_ID } from "../goals/new-project.ts";
import { designProblem, type GoalIssue, type GoalPlan, goalPlan, maxIssueBody, unknownIssues } from "../goals/plan.ts";
import { storeLaunchProblem } from "../goals/store-launch.ts";
import { agentChoice, type JobState, jobInput, jobState } from "../jobs/model.ts";
import { inTransaction, openDatabase } from "./database.ts";
import { recordAgentDecisions } from "./decisions.ts";
import { DesignStore } from "./designs.ts";
import { archivableStates, deleteHeldJob, isParked, JobNotArchivableError } from "./jobs.ts";
import { assertNotRemoved } from "./repositories.ts";
import { literals } from "./sql.ts";

export const goalInput = z
  .object({
    repositoryId: z.string().uuid(),
    title: z.string().trim().min(1).max(300),
    description: z.string().trim().max(20_000).default(""),
    provider: jobInput.shape.provider,
    // Used by the planner and by every job of the approved plan.
    model: jobInput.shape.model,
    effort: jobInput.shape.effort,
    // A different agent to plan with. Left out, the planner is the agent above.
    planner: agentChoice.optional(),
    // Start with a product brief: the planner writes one page and the goals that build it, for the owner to approve.
    product: z.boolean().optional(),
    // A product shown first as a design the owner approves: for a new repository, or one that has screens already.
    design: z.enum(["new", "existing"]).optional(),
    // Prepares the app for the App Store: the plan must hold the fixed launch jobs.
    storeLaunch: z.boolean().optional(),
  })
  .strict();

type GoalState = "draft" | "approved" | "cancelled";

export type Goal = {
  id: string;
  repositoryId: string;
  title: string;
  description: string;
  provider: "claude" | "codex" | "copilot";
  model?: string;
  effort?: string;
  // Set only when the planner is not the agent above.
  planner?: { provider: "claude" | "codex" | "copilot"; model?: string; effort?: string };
  state: GoalState;
  plannerJobId: string | null;
  // A project with no repository until its plan is approved; `repositoryId` is a placeholder until then.
  newProject?: boolean;
  // Still being talked through: no plan is written until the person asks for one.
  discussing?: boolean;
  // Starts with a product brief, which only the owner approves.
  product?: true;
  // Starts with a design for the owner to approve.
  design?: "new" | "existing";
  // Builds the sample-data app: the next phase waits until the owner says it looks right, which is `lookedAt`.
  lookCheck?: true;
  // Prepares the app for the App Store. Set when the goal is made.
  storeLaunch?: true;
  lookedAt?: number;
  // Made from the owner's words on how a look-check goal differs from its design.
  fixesGoalId?: string;
  // The goal this is a phase of, and its place among the phases.
  parentId?: string;
  phase?: number;
  archived?: boolean;
  createdAt: number;
  updatedAt: number;
};

export type StoredPlan = {
  id: number;
  jobId: string;
  generation: number;
  plan: GoalPlan;
  createdAt: number;
  // The design version sealed with this plan, if any.
  designVersion: number | null;
};

// Progress is derived from the goal and its jobs, never stored.
export type GoalProgress =
  | "waiting"
  | "discussing"
  | "planning"
  | "plan_ready"
  | "plan_failed"
  | "running"
  | "needs_review"
  | "done"
  | "cancelled";

export type GoalSummary = Goal & {
  // Set on a phase: the goal that was split, and which phase this is.
  parent?: { id: string; title: string; phase: number; of: number };
  // Set on a goal that was split: how many of its phases are done.
  phases?: { total: number; done: number };
  progress: GoalProgress;
  plannerState: JobState | null;
  jobs: { total: number; done: number; ready: number; failed: number };
  // The lead agent deals with what this goal waits for, so it does not wait for a person.
  withLead?: true;
};

export type GoalDetail = {
  goal: GoalSummary;
  plan: StoredPlan | null;
  messages: GoalMessage[];
  jobs: GoalJob[];
  issues: GoalIssueSummary[];
  children: ReturnType<GoalStore["phasesOf"]>;
};

// One job the approved plan created, in plan order, with the jobs it waits for.
export type GoalJob = {
  id: string;
  number: number;
  title: string;
  state: JobState;
  held: boolean;
  dependsOn: string[];
  // The agent asked something and gave its place back meanwhile.
  parked?: true;
};

export type GoalIssueSummary = { number: number; title: string; url: string; replaces?: number };

export type GoalMessage = {
  id: number;
  author: "you" | "planner";
  text: string;
  createdAt: number;
  // The lead agent wrote this in the owner's place.
  byLead?: true;
  // Who wrote a planner's reply. Replies from before this was kept have none.
  agent?: { provider: string; model?: string; effort?: string };
};

/** The plan's jobs in an order that respects what each waits for, otherwise as listed. */
function buildOrder(plan: Pick<GoalPlan, "jobs">): number[] {
  const order: number[] = [];
  const placed = new Set<number>();

  while (order.length < plan.jobs.length) {
    const next = plan.jobs.findIndex((job, index) => !placed.has(index) && job.dependsOn.every((at) => placed.has(at)));
    order.push(next);
    placed.add(next);
  }

  return order;
}

function describeJob(job: GoalPlan["jobs"][number], issues: string, origin: string): string {
  return [
    job.outcome,
    job.description,
    issues,
    job.acceptanceCriteria.length
      ? `Acceptance criteria:\n${job.acceptanceCriteria.map((item) => `- ${item}`).join("\n")}`
      : "",
    origin,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export class GoalStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoalStateError";
  }
}

// A failed job the lead agent split counts for its goal through the jobs that replaced it.
const notReplaced = "NOT EXISTS (SELECT 1 FROM jobs part WHERE part.split_from = jobs.id)";

const activeStates = ["claimed", "working", "waiting", "verifying"];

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
  model: z.string().nullable(),
  effort: z.string().nullable(),
  planner_provider: jobInput.shape.provider.nullable().default(null),
  planner_model: z.string().nullable().default(null),
  planner_effort: z.string().nullable().default(null),
  state: z.enum(["draft", "approved", "cancelled"]),
  planner_job_id: z.string().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
  archived: z.number().int().default(0),
  new_project: z.number().int().default(0),
  discussing: z.number().int().default(0),
  parent_goal_id: z.string().nullable().default(null),
  phase: z.number().int().nullable().default(null),
  product: z.number().int().default(0),
  design: z.enum(["new", "existing"]).nullable().default(null),
  look_check: z.number().int().default(0),
  store_launch: z.number().int().default(0),
  looked_at: z.number().int().nullable().default(null),
  fixes_goal_id: z.string().nullable().default(null),
});

const messageAgent = z
  .object({ provider: z.string(), model: z.string().nullable(), effort: z.string().nullable() })
  .transform(({ provider, model, effort }) => ({
    provider,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  }));

function toGoal(value: unknown): Goal {
  const row = goalRow.parse(value);
  return {
    id: row.id,
    repositoryId: row.repository_id,
    title: row.title,
    description: row.description,
    provider: row.provider,
    ...(row.model ? { model: row.model } : {}),
    ...(row.effort ? { effort: row.effort } : {}),
    ...(row.planner_provider
      ? {
          planner: {
            provider: row.planner_provider,
            ...(row.planner_model ? { model: row.planner_model } : {}),
            ...(row.planner_effort ? { effort: row.planner_effort } : {}),
          },
        }
      : {}),
    state: row.state,
    plannerJobId: row.planner_job_id,
    ...(row.archived ? { archived: true } : {}),
    ...(row.new_project ? { newProject: true } : {}),
    ...(row.discussing ? { discussing: true } : {}),
    ...(row.product ? { product: true } : {}),
    ...(row.design ? { design: row.design } : {}),
    ...(row.look_check ? { lookCheck: true } : {}),
    ...(row.store_launch ? { storeLaunch: true } : {}),
    ...(row.looked_at === null ? {} : { lookedAt: row.looked_at }),
    ...(row.fixes_goal_id ? { fixesGoalId: row.fixes_goal_id } : {}),
    ...(row.parent_goal_id ? { parentId: row.parent_goal_id, phase: row.phase ?? 1 } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class GoalStore {
  private readonly db: DatabaseSync;

  /** With an open connection instead of a path, its changes are part of the caller's transaction. */
  constructor(source: string | DatabaseSync) {
    this.db = typeof source === "string" ? openDatabase(source) : source;
  }

  /** Creates the goal and queues its planner job in one step. The planner only reads; it never delivers. */
  create(input: z.input<typeof goalInput>, now = Date.now(), issues: readonly GoalIssue[] = []): Goal {
    const data = goalInput.parse(input);
    assertNotRemoved(this.db, data.repositoryId);

    return this.transaction(() => {
      const id = randomUUID();
      const plannerJobId = this.insertPlannerJob(data, now);
      this.db
        .prepare(`
        INSERT INTO goals (id, repository_id, title, description, provider, state, planner_job_id, created_at, updated_at,
          model, effort, planner_provider, planner_model, planner_effort, product, design, store_launch)
        VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(
          id,
          data.repositoryId,
          data.title,
          data.description,
          data.provider,
          plannerJobId,
          now,
          now,
          data.model ?? null,
          data.effort ?? null,
          data.planner?.provider ?? null,
          data.planner?.model ?? null,
          data.planner?.effort ?? null,
          data.product && (data.repositoryId !== NEW_PROJECT_ID || data.design === "new") ? 1 : 0,
          data.design ?? null,
          data.storeLaunch ? 1 : 0,
        );

      // A designed product has no chat first: its planner asks its questions itself.
      if (data.repositoryId === NEW_PROJECT_ID) {
        this.db
          .prepare("UPDATE goals SET new_project = 1, discussing = ? WHERE id = ?")
          .run(data.design === "new" ? 0 : 1, id);
      }

      for (const issue of issues) {
        this.db
          .prepare("INSERT INTO goal_issues (goal_id, number, title, url, body) VALUES (?, ?, ?, ?, ?)")
          .run(id, issue.number, issue.title, issue.url, issue.body.slice(0, maxIssueBody));
      }

      return this.get(id)!;
    });
  }

  /** Changes who plans a draft goal and runs the jobs it will create. */
  setAgent(goalId: string, input: z.input<typeof agentChoice>, now = Date.now()): void {
    const choice = agentChoice.parse(input);

    this.transaction(() => {
      const goal = this.get(goalId);

      if (!goal) {
        throw new GoalNotFoundError();
      }

      if (goal.state !== "draft") {
        throw new GoalStateError("This goal's plan is settled; change the agent on its jobs instead");
      }

      const planner = goal.plannerJobId
        ? this.db.prepare("SELECT state FROM jobs WHERE id = ?").get(goal.plannerJobId)
        : undefined;

      if (planner && activeStates.includes(z.object({ state: z.string() }).parse(planner).state)) {
        throw new GoalStateError("The planner is working; change the agent when it has finished");
      }

      const values = [choice.provider, choice.model ?? null, choice.effort ?? null] as const;
      this.db
        .prepare("UPDATE goals SET provider = ?, model = ?, effort = ?, updated_at = ? WHERE id = ?")
        .run(...values, now, goalId);

      // A planner that was chosen separately stays as it is.
      if (goal.plannerJobId && !goal.planner) {
        this.db
          .prepare("UPDATE jobs SET provider = ?, model = ?, effort = ? WHERE id = ?")
          .run(...values, goal.plannerJobId);
      }
    });
  }

  /** Chooses the agent that plans a draft goal, or null to plan with the agent that builds its jobs. */
  setPlanner(goalId: string, input: z.input<typeof agentChoice> | null, now = Date.now()): void {
    const choice = input === null ? null : agentChoice.parse(input);

    this.transaction(() => {
      const goal = this.get(goalId);

      if (!goal) {
        throw new GoalNotFoundError();
      }

      if (goal.state !== "draft") {
        throw new GoalStateError("This goal's plan is settled");
      }

      const planner = goal.plannerJobId
        ? this.db.prepare("SELECT state FROM jobs WHERE id = ?").get(goal.plannerJobId)
        : undefined;

      if (planner && activeStates.includes(z.object({ state: z.string() }).parse(planner).state)) {
        throw new GoalStateError("The planner is working; change it when it has finished");
      }

      this.db
        .prepare(`
        UPDATE goals SET planner_provider = ?, planner_model = ?, planner_effort = ?, updated_at = ? WHERE id = ?
      `)
        .run(choice?.provider ?? null, choice?.model ?? null, choice?.effort ?? null, now, goalId);

      if (goal.plannerJobId) {
        const used = choice ?? goal;
        this.db
          .prepare("UPDATE jobs SET provider = ?, model = ?, effort = ? WHERE id = ?")
          .run(used.provider, used.model ?? null, used.effort ?? null, goal.plannerJobId);
      }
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

  /** The goal whose plan made this job. */
  ofJob(jobId: string): Goal | null {
    const row = this.db.prepare("SELECT * FROM goals WHERE id = (SELECT goal_id FROM jobs WHERE id = ?)").get(jobId);
    return row ? toGoal(row) : null;
  }

  latestPlan(goalId: string): StoredPlan | null {
    const row = this.db
      .prepare(`
      SELECT id, job_id, generation, plan, created_at, design_version FROM goal_plans
      WHERE goal_id = ? ORDER BY id DESC LIMIT 1
    `)
      .get(goalId);

    if (!row) {
      return null;
    }

    const value = z
      .object({
        id: z.number().int(),
        job_id: z.string(),
        generation: z.number().int(),
        plan: z.string(),
        created_at: z.number(),
        design_version: z.number().int().nullable(),
      })
      .parse(row);
    return {
      id: value.id,
      jobId: value.job_id,
      generation: value.generation,
      plan: goalPlan.parse(JSON.parse(value.plan)),
      createdAt: value.created_at,
      designVersion: value.design_version,
    };
  }

  /** The design version sealed with the goal's newest plan, or null. */
  private latestDesignVersion(goalId: string): number | null {
    const row = this.db
      .prepare("SELECT design_version FROM goal_plans WHERE goal_id = ? ORDER BY id DESC LIMIT 1")
      .get(goalId);

    return row ? z.object({ design_version: z.number().int().nullable() }).parse(row).design_version : null;
  }

  list(input: { repositoryId?: string; archived?: boolean } = {}): GoalSummary[] {
    const repositoryId = input.repositoryId === undefined ? undefined : z.string().uuid().parse(input.repositoryId);
    const rows = this.db
      .prepare(`
      SELECT * FROM goals WHERE archived = ? ${repositoryId ? "AND repository_id = ?" : ""}
      ORDER BY created_at DESC LIMIT 200
    `)
      .all(input.archived ? 1 : 0, ...(repositoryId ? [repositoryId] : []));

    return rows.map((row) => this.summarize(toGoal(row)));
  }

  /** Whether a launch goal for the repository is still going: not done and not cancelled. */
  hasOpenStoreLaunch(repositoryId: string): boolean {
    return this.list({ repositoryId }).some(
      (goal) => goal.storeLaunch && goal.progress !== "done" && goal.progress !== "cancelled",
    );
  }

  /**
   * Whether a launch goal of the repository was finished before the time (ISO). A goal finishes when its last job
   * reaches done; the goal's own last change stands in when no such event was kept. A put-away goal still counts.
   */
  launchFinishedBefore(repositoryId: string, before: string): boolean {
    const cutoff = Date.parse(before);

    return [false, true]
      .flatMap((archived) => this.list({ repositoryId, archived }))
      .filter((goal) => goal.storeLaunch && goal.progress === "done")
      .some((goal) => {
        const row = this.db
          .prepare(`
          SELECT MAX(e.created_at) AS at FROM job_events e JOIN jobs j ON j.id = e.job_id
          WHERE (j.goal_id = ?1 OR j.goal_id IN (SELECT id FROM goals WHERE parent_goal_id = ?1))
            AND e.type = 'state_changed' AND json_extract(e.data, '$.to') = 'done'
        `)
          .get(goal.id);
        const last = Date.parse(z.object({ at: z.string().nullable() }).parse(row).at ?? "");

        return (Number.isNaN(last) ? goal.updatedAt : last) < cutoff;
      });
  }

  /** The ids of a repository's goals that are done, newest first. */
  doneGoalIds(repositoryId: string): string[] {
    return this.list({ repositoryId })
      .filter((goal) => goal.progress === "done")
      .map((goal) => goal.id);
  }

  /** Put a finished or cancelled goal away with its finished jobs, or bring them all back. */
  /** Gives the goal the product's name, so the dashboard and Slack show it instead of the request's first line. */
  rename(goalId: string, title: string, now = Date.now()): void {
    const name = z.string().trim().min(1).max(120).parse(title);
    const changed = this.db
      .prepare("UPDATE goals SET title = ?, updated_at = ? WHERE id = ?")
      .run(name, now, z.string().uuid().parse(goalId)).changes;

    if (changed === 0) {
      throw new GoalNotFoundError();
    }
  }

  setArchived(id: string, archived: boolean): void {
    this.transaction(() => {
      const goal = this.summary(z.string().uuid().parse(id));

      if (!goal) {
        throw new GoalNotFoundError();
      }

      if (archived && goal.progress !== "done" && goal.progress !== "cancelled") {
        throw new JobNotArchivableError();
      }

      const value = archived ? 1 : 0;
      this.db.prepare("UPDATE goals SET archived = ? WHERE id = ?").run(value, id);
      this.db
        .prepare(`
        UPDATE jobs SET archived = ? WHERE (goal_id = ? OR id = ?)
          ${archived ? `AND state IN (${literals(archivableStates)})` : ""}
      `)
        .run(value, id, goal.plannerJobId);
    });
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
    const states = this.db
      .prepare(`SELECT id, state FROM jobs WHERE goal_id = ? AND ${notReplaced}`)
      .all(goal.id)
      .map((row) => z.object({ id: z.string(), state: z.string() }).parse(row))
      // A job that waits for an answer has not failed.
      .map((job) => (isParked(this.db, job.id) ? "waiting" : job.state));
    const jobs = {
      total: states.length,
      done: states.filter((state) => state === "done").length,
      ready: states.filter((state) => state === "ready").length,
      failed: states.filter((state) => ["failed", "stopped", "interrupted"].includes(state)).length,
    };
    const hasPlan = Boolean(this.db.prepare("SELECT 1 FROM goal_plans WHERE goal_id = ? LIMIT 1").get(goal.id));
    const children = this.childrenOf(goal.id);
    const waiting =
      goal.state === "draft" &&
      Boolean(
        goal.parentId &&
          goal.plannerJobId &&
          this.db.prepare("SELECT 1 FROM jobs WHERE id = ? AND held = 1 AND state = 'queued'").get(goal.plannerJobId),
      );
    const asking = Boolean(goal.plannerJobId && isParked(this.db, goal.plannerJobId));
    const failed = !asking && Boolean(plannerState && ["failed", "stopped", "interrupted"].includes(plannerState));
    const progress: GoalProgress =
      goal.state === "cancelled"
        ? "cancelled"
        : waiting
          ? "waiting"
          : children.length > 0 && goal.state === "approved"
            ? children.every((child) => child.progress === "done")
              ? "done"
              : children.some((child) => child.progress === "needs_review" || child.progress === "plan_ready")
                ? "needs_review"
                : "running"
            : goal.state === "draft" && (goal.discussing || asking)
              ? plannerState === "done" || asking
                ? "discussing"
                : failed
                  ? "plan_failed"
                  : "planning"
              : goal.state === "approved"
                ? jobs.total > 0 && jobs.done === jobs.total
                  ? "done"
                  : jobs.ready > 0
                    ? "needs_review"
                    : "running"
                : (plannerState === "ready" || plannerState === "done") && hasPlan
                  ? "plan_ready"
                  : failed
                    ? "plan_failed"
                    : "planning";

    const parent = goal.parentId ? this.get(goal.parentId) : null;
    const siblings = goal.parentId
      ? Number(
          (this.db.prepare("SELECT count(*) c FROM goals WHERE parent_goal_id = ?").get(goal.parentId) as { c: number })
            .c,
        )
      : 0;

    return {
      ...goal,
      ...(parent ? { parent: { id: parent.id, title: parent.title, phase: goal.phase ?? 1, of: siblings } } : {}),
      ...(children.length
        ? { phases: { total: children.length, done: children.filter((child) => child.progress === "done").length } }
        : {}),
      progress,
      plannerState,
      jobs,
      ...(this.isWithLead(goal, progress, children) ? { withLead: true as const } : {}),
    };
  }

  private isWithLead(goal: Goal, progress: GoalProgress, children: GoalSummary[]): boolean {
    if (progress !== "plan_ready" && progress !== "plan_failed" && progress !== "needs_review") {
      return false;
    }

    if (children.length > 0) {
      return children.every(
        (child) => child.withLead || (child.progress !== "needs_review" && child.progress !== "plan_ready"),
      );
    }

    return Boolean(
      this.db
        .prepare(`
        SELECT 1 FROM repositories r WHERE r.id = ? AND r.lead_enabled = 1 AND r.removed = 0
          AND NOT EXISTS (SELECT 1 FROM lead_settings WHERE paused = 1)
          AND NOT EXISTS (
            SELECT 1 FROM lead_items i LEFT JOIN jobs j ON j.id = i.subject_job_id
            WHERE i.state = 'open' AND (i.subject_goal_id = ? OR i.subject_job_id = ? OR j.goal_id = ?)
          )
      `)
        .get(goal.repositoryId, goal.id, goal.plannerJobId ?? null, goal.id),
    );
  }

  /** Everything the goal page shows. The API and the live stream both send exactly this. */
  detail(goalId: string): GoalDetail | null {
    const goal = this.summary(goalId);

    return (
      goal && {
        goal,
        plan: this.latestPlan(goalId),
        messages: this.messages(goalId),
        jobs: this.jobsOf(goalId),
        issues: this.issuesOf(goalId),
        children: this.phasesOf(goalId),
      }
    );
  }

  /** The phases a split goal was made into, as the goal page lists them. */
  phasesOf(goalId: string): {
    id: string;
    title: string;
    phase: number | undefined;
    progress: GoalProgress;
    jobs: { total: number; done: number };
    withLead?: true;
  }[] {
    return this.childrenOf(goalId).map((child) => ({
      id: child.id,
      title: child.title,
      phase: child.phase,
      progress: child.progress,
      jobs: child.jobs,
      ...(child.withLead ? { withLead: true as const } : {}),
    }));
  }

  /** The phases a split goal was made into, in order. */
  childrenOf(goalId: string): GoalSummary[] {
    return this.db
      .prepare("SELECT * FROM goals WHERE parent_goal_id = ? ORDER BY phase, created_at")
      .all(goalId)
      .map((row) => this.summarize(toGoal(row)));
  }

  /**
   * The GitHub issues a goal plans. `replaces` is the number of a job already made from the issue that approving the
   * plan would replace, because it is on hold and has never run.
   */
  issuesOf(goalId: string): GoalIssueSummary[] {
    return this.db
      .prepare(`
      SELECT given.number, given.title, given.url,
        (SELECT jobs.number FROM external_issues link
          JOIN jobs ON jobs.id = link.job_id AND jobs.state = 'queued' AND jobs.held = 1
          WHERE link.repository_id = goals.repository_id AND link.provider = 'github'
            AND link.external_id = CAST(given.number AS TEXT)
            AND jobs.goal_id IS NOT goals.id
            AND NOT EXISTS (SELECT 1 FROM job_attempts WHERE job_id = jobs.id)) AS replaces
      FROM goal_issues given JOIN goals ON goals.id = given.goal_id
      WHERE given.goal_id = ? ORDER BY given.number
    `)
      .all(goalId)
      .map((value) => {
        const row = z
          .object({
            number: z.number().int(),
            title: z.string(),
            url: z.string(),
            replaces: z.number().int().nullable(),
          })
          .parse(value);
        return {
          number: row.number,
          title: row.title,
          url: row.url,
          ...(row.replaces === null ? {} : { replaces: row.replaces }),
        };
      });
  }

  jobsOf(goalId: string): GoalJob[] {
    const rows = this.db
      .prepare(`
      SELECT id, number, title, state, held FROM jobs WHERE goal_id = ? AND ${notReplaced} ORDER BY created_at, rowid LIMIT 50
    `)
      .all(goalId);
    const waits = this.db.prepare("SELECT depends_on_job_id FROM job_dependencies WHERE job_id = ? ORDER BY rowid");

    return rows.map((value) => {
      const row = z
        .object({
          id: z.string(),
          number: z.number().int(),
          title: z.string(),
          state: z.string(),
          held: z.number(),
        })
        .parse(value);
      return {
        id: row.id,
        number: row.number,
        title: row.title,
        state: jobState.parse(row.state),
        held: row.held === 1,
        dependsOn: waits
          .all(row.id)
          .map((item) => z.object({ depends_on_job_id: z.string() }).parse(item).depends_on_job_id),
        ...(isParked(this.db, row.id) ? { parked: true as const } : {}),
      };
    });
  }

  messages(goalId: string, after = 0): GoalMessage[] {
    return this.db
      .prepare(`
      SELECT id, author, text, created_at, agent, by_lead FROM goal_messages WHERE goal_id = ? AND id > ? ORDER BY id LIMIT 200
    `)
      .all(goalId, after)
      .map((value) => {
        const row = z
          .object({
            id: z.number().int(),
            author: z.enum(["you", "planner"]),
            text: z.string(),
            created_at: z.number().int(),
            agent: z.string().nullable(),
            by_lead: z.number().int(),
          })
          .parse(value);
        return {
          id: row.id,
          author: row.author,
          text: row.text,
          createdAt: row.created_at,
          ...(row.by_lead ? { byLead: true as const } : {}),
          ...(row.agent ? { agent: messageAgent.parse(JSON.parse(row.agent)) } : {}),
        };
      });
  }

  /**
   * Adds the person's message to a draft goal's chat. When the planner is not running, its job is queued again so it
   * replies with a new plan; a queued or running planner reads the message on its next run.
   */
  say(
    goalId: string,
    text: string,
    now = Date.now(),
    options: { by?: "lead" } = {},
  ): { message: GoalMessage; replanning: boolean } {
    const body = z.string().trim().min(1).max(4_000).parse(text);

    return this.transaction(() => {
      const goal = this.get(goalId);

      if (!goal) {
        throw new GoalNotFoundError();
      }

      if (goal.state !== "draft") {
        throw new GoalStateError("The plan was already approved or the goal was cancelled");
      }

      const id = Number(
        this.db
          .prepare(`
        INSERT INTO goal_messages (goal_id, author, text, created_at, by_lead) VALUES (?, 'you', ?, ?, ?)
      `)
          .run(goalId, body, now, options.by ? 1 : 0).lastInsertRowid,
      );
      let replanning = false;

      if (goal.plannerJobId) {
        const job = z
          .object({ state: z.string(), version: z.number().int() })
          .parse(this.db.prepare("SELECT state, version FROM jobs WHERE id = ?").get(goal.plannerJobId));

        if (["ready", "failed", "stopped", "interrupted", "done"].includes(job.state)) {
          this.moveJob(goal.plannerJobId, job.state, job.version, "queued", now, options.by);
          replanning = true;
        } else {
          replanning = job.state === "queued" || activeStates.includes(job.state);
        }
      }

      this.touch(goalId, now);
      return { message: { id, author: "you" as const, text: body, createdAt: now }, replanning };
    });
  }

  /** Ends the talking: the planner is queued to write the plan. */
  writePlan(goalId: string, now = Date.now()): void {
    this.transaction(() => {
      const goal = this.get(goalId);

      if (!goal) {
        throw new GoalNotFoundError();
      }

      if (goal.state !== "draft" || !goal.discussing || !goal.plannerJobId) {
        throw new GoalStateError("This goal is not waiting for you to ask for its plan");
      }

      const job = this.plannerJob(goal.plannerJobId);

      if (activeStates.includes(job.state)) {
        throw new GoalStateError("The planner is replying; ask for the plan when it has finished");
      }

      if (job.state !== "queued") {
        this.moveJob(goal.plannerJobId, job.state, job.version, "queued", now);
      }

      this.db.prepare("UPDATE goals SET discussing = 0, updated_at = ? WHERE id = ?").run(now, goalId);
    });
  }

  /** Refuses a goal whose plan cannot be approved now, before anything is created for it elsewhere. */
  assertApprovable(goalId: string): void {
    const goal = this.get(goalId);

    if (!goal) {
      throw new GoalNotFoundError();
    }

    if (goal.state !== "draft") {
      throw new GoalStateError("This goal's plan was already approved or the goal was cancelled");
    }

    if (goal.discussing) {
      throw new GoalStateError("Ask for the plan first");
    }

    const planner = goal.plannerJobId ? this.plannerJob(goal.plannerJobId).state : null;

    if (planner && (planner === "queued" || activeStates.includes(planner))) {
      throw new GoalStateError("The planner is still working on this goal; wait for its plan");
    }
  }

  /** Moves a new project's goal into the repository created for it, with what its planner decided. */
  assignRepository(goalId: string, repositoryId: string, now = Date.now()): void {
    this.transaction(() => {
      const goal = this.get(goalId);

      if (!goal) {
        throw new GoalNotFoundError();
      }

      this.db.prepare("UPDATE goals SET repository_id = ?, updated_at = ? WHERE id = ?").run(repositoryId, now, goalId);

      if (!goal.plannerJobId) {
        return;
      }

      this.db.prepare("UPDATE jobs SET repository_id = ? WHERE id = ?").run(repositoryId, goal.plannerJobId);
      const row = this.db
        .prepare(`
        SELECT decisions FROM goal_plans WHERE goal_id = ? AND decisions IS NOT NULL ORDER BY id DESC LIMIT 1
      `)
        .get(goalId);

      if (row) {
        const { decisions } = z.object({ decisions: z.string() }).parse(row);
        recordAgentDecisions(this.db, { id: goal.plannerJobId, repositoryId }, JSON.parse(decisions), now);
      }
    });
  }

  /**
   * Turns the plan the person approved (possibly edited) into queued jobs with their dependencies, in one step.
   * Jobs are held when `held` is set, so they wait for a release on the board.
   */
  approve(
    goalId: string,
    input: unknown,
    // `replaced` receives the numbers of the held jobs this approval removed.
    options: { held?: boolean; replaced?: number[] } = {},
    now = Date.now(),
  ): string[] {
    const plan = goalPlan.parse(input);

    if (plan.phases) {
      throw new GoalStateError("This plan is a split into phases; approve it as a split");
    }

    return this.transaction(() => {
      this.assertApprovable(goalId);
      const goal = this.get(goalId)!;

      if (goal.repositoryId === NEW_PROJECT_ID) {
        throw new GoalStateError("This project's repository has not been created yet");
      }

      const launchProblem = storeLaunchProblem(plan, goal.storeLaunch === true);

      if (launchProblem) {
        throw new GoalStateError(launchProblem);
      }

      const given = this.issuesOf(goalId);
      const unknown = unknownIssues(plan, given);

      if (unknown.length) {
        throw new GoalStateError(`The plan names issue #${unknown.join(", #")}, which this goal was not given`);
      }

      const urls = new Map(given.map((issue) => [issue.number, issue.url]));
      const ids = plan.jobs.map(() => randomUUID());
      plan.jobs.forEach((job, index) => {
        const description = describeJob(
          job,
          job.issues.map((number) => `GitHub issue #${number}: ${urls.get(number)}`).join("\n"),
          `Part of the goal "${goal.title}" (job ${index + 1} of ${plan.jobs.length}).`,
        );
        this.insertJob(
          {
            id: ids[index],
            repositoryId: goal.repositoryId,
            title: job.title,
            description,
            provider: goal.provider,
            model: goal.model,
            effort: goal.effort,
            changeType: job.changeType,
            held: options.held === true,
            goalId: goal.id,
          },
          now + index,
        );
      });
      plan.jobs.forEach((job, index) => {
        // In a new project nothing can start before the job that sets it up.
        const dependsOn = goal.newProject && index > 0 && job.dependsOn.length === 0 ? [0] : job.dependsOn;

        for (const dependency of dependsOn) {
          this.db
            .prepare("INSERT INTO job_dependencies (job_id, depends_on_job_id) VALUES (?, ?)")
            .run(ids[index], ids[dependency]);
        }
      });
      this.linkIssues(goal.repositoryId, plan, ids, urls, options.replaced);
      this.db.prepare("UPDATE goals SET state = 'approved', updated_at = ? WHERE id = ?").run(now, goalId);

      return ids;
    });
  }

  /**
   * Approves a plan that splits the goal into phases: each becomes a goal of its own, in order. The first is planned
   * now; each later one waits until the one before it is finished (or is started by hand). Returns the new goals.
   */
  approvePhases(goalId: string, input: unknown, now = Date.now()): string[] {
    const plan = goalPlan.parse(input);

    if (!plan.phases) {
      throw new GoalStateError("This plan lists jobs, not phases");
    }

    const phases = plan.phases;

    return this.transaction(() => {
      this.assertApprovable(goalId);
      const goal = this.get(goalId)!;

      if (goal.storeLaunch) {
        throw new GoalStateError("A launch plan lists its jobs, not phases.");
      }

      if (goal.parentId) {
        throw new GoalStateError("A phase cannot be split again; plan its jobs");
      }

      if (goal.repositoryId === NEW_PROJECT_ID) {
        throw new GoalStateError("This project's repository has not been created yet");
      }

      const designed =
        // The plan being approved names its own design: an older version the owner was not shown does not count.
        goal.design === "new" || (goal.design === "existing" && this.latestDesignVersion(goalId) !== null);
      const problem = designed ? designProblem(plan, goal.newProject === true) : null;

      if (problem) {
        throw new GoalStateError(problem);
      }

      const outline = phases.map((phase, index) => `${index + 1}. ${phase.title}`).join("\n");
      const ids = phases.map((phase, index) => {
        const id = randomUUID();
        const description = [
          phase.description,
          designed && index === 0 && "Build to the approved design in `design/`.",
          plan.brief && `The product brief the owner approved:\n\n${plan.brief}`,
          `This is phase ${index + 1} of ${phases.length} of the goal "${goal.title}". Plan only this phase; the others ` +
            "are planned after it is finished.",
          `The phases:\n${outline}`,
          goal.description && `The whole goal:\n${goal.description}`,
        ]
          .filter(Boolean)
          .join("\n\n");
        const plannerJobId = this.insertPlannerJob(
          {
            repositoryId: goal.repositoryId,
            title: phase.title,
            description,
            provider: goal.provider,
            model: goal.model,
            effort: goal.effort,
            planner: goal.planner,
          },
          now + index,
          index > 0,
        );

        this.db
          .prepare(`
          INSERT INTO goals (id, repository_id, title, description, provider, state, planner_job_id, created_at,
            updated_at, model, effort, planner_provider, planner_model, planner_effort, parent_goal_id, phase, look_check)
          VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
          .run(
            id,
            goal.repositoryId,
            phase.title.slice(0, 300),
            description,
            goal.provider,
            plannerJobId,
            now + index,
            now + index,
            goal.model ?? null,
            goal.effort ?? null,
            goal.planner?.provider ?? null,
            goal.planner?.model ?? null,
            goal.planner?.effort ?? null,
            goalId,
            index + 1,
            // The owner's look before goal 2 is for new products only.
            goal.design === "new" && phase.sampleApp ? 1 : 0,
          );
        return id;
      });

      this.db.prepare("UPDATE goals SET state = 'approved', updated_at = ? WHERE id = ?").run(now, goalId);
      return ids;
    });
  }

  /** Why the lead agent may not split this job, in words that follow "but". Null when it may. */
  splitProblem(jobId: string): string | null {
    const row = z.object({ split_from: z.string().nullable(), secrets: z.number() }).parse(
      this.db
        .prepare(`
          SELECT split_from, (SELECT COUNT(*) FROM job_environment WHERE job_id = jobs.id) AS secrets
          FROM jobs WHERE id = ?
        `)
        .get(jobId),
    );

    return row.split_from
      ? "it was already made by a split"
      : row.secrets
        ? "it has variables of its own, which only you can give to other jobs"
        : null;
  }

  /**
   * Replaces a failed job with smaller ones in the same goal. They start afresh from the main branch. Whatever waited
   * for the old job waits for all of them, and the old one is put away. Returns the new jobs.
   */
  splitJob(jobId: string, parts: GoalPlan["jobs"], now = Date.now()): string[] {
    return this.transaction(() => {
      const old = z
        .object({
          number: z.number().int(),
          title: z.string(),
          repository_id: z.string(),
          provider: z.string(),
          model: z.string().nullable(),
          effort: z.string().nullable(),
          goal_id: z.string().nullable(),
        })
        .parse(
          this.db
            .prepare("SELECT number, title, repository_id, provider, model, effort, goal_id FROM jobs WHERE id = ?")
            .get(jobId),
        );
      const ids = parts.map(() => randomUUID());
      const wait = this.db.prepare("INSERT OR IGNORE INTO job_dependencies (job_id, depends_on_job_id) VALUES (?, ?)");

      parts.forEach((part, index) => {
        this.insertJob(
          {
            id: ids[index],
            repositoryId: old.repository_id,
            title: part.title,
            description: describeJob(
              part,
              "",
              `Part ${index + 1} of ${parts.length} of job #${old.number}, "${old.title}", which was split.`,
            ),
            provider: old.provider,
            model: old.model ?? undefined,
            effort: old.effort ?? undefined,
            changeType: part.changeType,
            held: false,
            goalId: old.goal_id,
          },
          now + index,
        );
        this.db.prepare("UPDATE jobs SET split_from = ? WHERE id = ?").run(jobId, ids[index]);
      });
      parts.forEach((part, index) => {
        for (const dependency of part.dependsOn) {
          wait.run(ids[index], ids[dependency]);
        }
      });

      for (const row of this.db.prepare("SELECT job_id FROM job_dependencies WHERE depends_on_job_id = ?").all(jobId)) {
        for (const id of ids) {
          wait.run(z.object({ job_id: z.string() }).parse(row).job_id, id);
        }
      }

      this.db.prepare("DELETE FROM job_dependencies WHERE depends_on_job_id = ?").run(jobId);
      this.moveIssues(jobId, parts, ids);
      this.db.prepare("UPDATE jobs SET archived = 1, version = version + 1 WHERE id = ?").run(jobId);

      return ids;
    });
  }

  /** The old job's issues are closed by the last of its parts, which then waits for the others. */
  private moveIssues(jobId: string, parts: GoalPlan["jobs"], ids: string[]): void {
    if (!this.db.prepare("SELECT 1 FROM job_issues WHERE job_id = ?").get(jobId)) {
      return;
    }

    const last = ids[buildOrder({ jobs: parts }).at(-1)!];

    for (const id of ids) {
      if (id !== last) {
        this.db
          .prepare("INSERT OR IGNORE INTO job_dependencies (job_id, depends_on_job_id) VALUES (?, ?)")
          .run(last, id);
      }
    }

    this.db.prepare("UPDATE job_issues SET job_id = ? WHERE job_id = ?").run(last, jobId);
    this.db.prepare("UPDATE external_issues SET job_id = ? WHERE job_id = ?").run(last, jobId);
  }

  /** Plans the phases whose turn has come: the one before them is finished. Returns the goals started. */
  startReadyPhases(now = Date.now()): string[] {
    const waiting = this.db
      .prepare(`
      SELECT g.id, g.planner_job_id, g.parent_goal_id, g.phase FROM goals g
      JOIN jobs p ON p.id = g.planner_job_id AND p.held = 1 AND p.state = 'queued'
      WHERE g.parent_goal_id IS NOT NULL AND g.state = 'draft'
    `)
      .all()
      .map((row) =>
        z
          .object({
            id: z.string(),
            planner_job_id: z.string(),
            parent_goal_id: z.string(),
            phase: z.number().int(),
          })
          .parse(row),
      );
    const started: string[] = [];

    for (const phase of waiting) {
      const row = this.db
        .prepare("SELECT id, look_check, looked_at FROM goals WHERE parent_goal_id = ? AND phase = ?")
        .get(phase.parent_goal_id, phase.phase - 1);
      const before =
        row && z.object({ id: z.string(), look_check: z.number(), looked_at: z.number().nullable() }).parse(row);
      // The owner looks at the sample-data app before anything is built on it.
      const looked = before && (!before.look_check || before.looked_at !== null);

      if (before && looked && this.isFinished(before.id)) {
        this.db.prepare("UPDATE jobs SET held = 0 WHERE id = ?").run(phase.planner_job_id);
        this.touch(phase.id, now);
        started.push(phase.id);
      }
    }

    return started;
  }

  /** Plans a waiting phase now, without waiting for the one before it. */
  startPhase(goalId: string, now = Date.now()): void {
    this.transaction(() => {
      const goal = this.get(goalId);

      if (!goal) {
        throw new GoalNotFoundError();
      }

      const released =
        goal.state === "draft" && goal.plannerJobId
          ? this.db
              .prepare("UPDATE jobs SET held = 0 WHERE id = ? AND held = 1 AND state = 'queued'")
              .run(goal.plannerJobId).changes > 0
          : false;

      if (!released) {
        throw new GoalStateError("This goal is not a phase that is waiting");
      }

      this.touch(goalId, now);
    });
  }

  /** Records the owner's Looks right on a look-check goal. False when it is not one, or was already looked at. */
  lookedRight(goalId: string, now = Date.now()): boolean {
    return (
      this.db
        .prepare("UPDATE goals SET looked_at = ?, updated_at = ? WHERE id = ? AND look_check = 1 AND looked_at IS NULL")
        .run(now, now, goalId).changes > 0
    );
  }

  /** A goal that fixes what the owner says differs from the design, while the look-check goal waits for their look. */
  addFix(goalId: string, words: string, now = Date.now()): Goal {
    const body = z.string().trim().min(1).max(4_000).parse(words);

    return this.transaction(() => {
      const goal = this.get(goalId);

      if (!goal) {
        throw new GoalNotFoundError();
      }

      if (!goal.lookCheck || goal.lookedAt !== undefined) {
        throw new GoalStateError("This goal is not waiting for you to look at it");
      }

      const fix = {
        repositoryId: goal.repositoryId,
        title: `Fix: ${goal.title}`.slice(0, 300),
        description: `${body}\n\nCompare with \`design/\`.`,
        provider: goal.provider,
        model: goal.model,
        effort: goal.effort,
        planner: goal.planner,
      };
      const id = randomUUID();
      const plannerJobId = this.insertPlannerJob(fix, now);
      this.db
        .prepare(`
        INSERT INTO goals (id, repository_id, title, description, provider, state, planner_job_id, created_at, updated_at,
          model, effort, planner_provider, planner_model, planner_effort, fixes_goal_id)
        VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(
          id,
          fix.repositoryId,
          fix.title,
          fix.description,
          fix.provider,
          plannerJobId,
          now,
          now,
          fix.model ?? null,
          fix.effort ?? null,
          fix.planner?.provider ?? null,
          fix.planner?.model ?? null,
          fix.planner?.effort ?? null,
          goalId,
        );

      return this.get(id)!;
    });
  }

  /**
   * Goals in the lead agent's repositories whose last job was finished since then. A goal in phases is finished when
   * all of them are; a phase by itself is not told.
   */
  finishedSince(since: number): { id: string; at: string }[] {
    const recent = this.db
      .prepare(`
      SELECT COALESCE(g.parent_goal_id, g.id) AS id, MAX(e.created_at) AS at
      FROM job_events e JOIN jobs j ON j.id = e.job_id AND j.state = 'done' JOIN goals g ON g.id = j.goal_id
      JOIN repositories r ON r.id = g.repository_id AND r.lead_enabled = 1
      WHERE e.created_at >= ? AND e.type = 'state_changed' AND json_extract(e.data, '$.to') = 'done'
      GROUP BY 1
    `)
      .all(new Date(since).toISOString())
      .map((row) => z.object({ id: z.string(), at: z.string() }).parse(row));

    return recent.filter(({ id }) => {
      const phases = this.db
        .prepare("SELECT id FROM goals WHERE parent_goal_id = ? AND state <> 'cancelled'")
        .all(id)
        .map((row) => z.object({ id: z.string() }).parse(row).id);

      return phases.length ? phases.every((phase) => this.isFinished(phase)) : this.isFinished(id);
    });
  }

  /** An approved goal whose jobs are all done. */
  private isFinished(goalId: string): boolean {
    const row = this.db
      .prepare(`
      SELECT (SELECT state FROM goals WHERE id = ?) state, count(*) total, sum(state = 'done') done
      FROM jobs WHERE goal_id = ? AND ${notReplaced}
    `)
      .get(goalId, goalId) as { state: string | null; total: number; done: number | null };

    return row.state === "approved" && row.total > 0 && Number(row.done ?? 0) === Number(row.total);
  }

  /**
   * Links the approved jobs to their issues. The last job of an issue closes it and waits for the others. Held jobs
   * made from the same issues earlier are removed, so there are not two of each.
   */
  private linkIssues(
    repositoryId: string,
    plan: GoalPlan,
    ids: string[],
    urls: Map<number, string>,
    replaced?: number[],
  ): void {
    const covering = new Map<number, number[]>();

    for (const index of buildOrder(plan)) {
      for (const number of new Set(plan.jobs[index].issues)) {
        covering.set(number, [...(covering.get(number) ?? []), index]);
      }
    }

    this.replaceHeldJobs(repositoryId, [...covering.keys()], replaced);

    for (const [number, indexes] of covering) {
      const closer = indexes.at(-1)!;

      for (const index of indexes) {
        if (index !== closer) {
          this.db
            .prepare("INSERT OR IGNORE INTO job_dependencies (job_id, depends_on_job_id) VALUES (?, ?)")
            .run(ids[closer], ids[index]);
        }

        this.db
          .prepare("INSERT INTO job_issues (job_id, number, closes) VALUES (?, ?, ?)")
          .run(ids[index], number, index === closer ? 1 : 0);
      }

      // An issue whose earlier job has already started stays pointing at that job.
      this.db
        .prepare(`
        INSERT OR IGNORE INTO external_issues (repository_id, provider, external_id, url, job_id)
        VALUES (?, 'github', ?, ?, ?)
      `)
        .run(repositoryId, String(number), urls.get(number)!, ids[closer]);
    }
  }

  private replaceHeldJobs(repositoryId: string, numbers: number[], replaced?: number[]): void {
    const planned = new Set(numbers);

    for (const number of numbers) {
      const row = this.db
        .prepare(`
        SELECT jobs.id, jobs.number FROM external_issues link JOIN jobs ON jobs.id = link.job_id
        WHERE link.repository_id = ? AND link.provider = 'github' AND link.external_id = ?
          AND jobs.state = 'queued' AND jobs.held = 1
          AND NOT EXISTS (SELECT 1 FROM job_attempts WHERE job_id = jobs.id)
      `)
        .get(repositoryId, String(number));

      if (!row) {
        continue;
      }

      const job = z.object({ id: z.string(), number: z.number().int() }).parse(row);
      const covers = this.db
        .prepare("SELECT number FROM job_issues WHERE job_id = ?")
        .all(job.id)
        .map((value) => z.object({ number: z.number().int() }).parse(value).number);

      // A job that also covers an issue left out of this plan stays.
      if (covers.every((item) => planned.has(item))) {
        deleteHeldJob(this.db, job.id);
        replaced?.push(job.number);
      }
    }
  }

  /** Cancels a goal. A planner that has not started is stopped; jobs already created stay as they are. */
  cancel(goalId: string, now = Date.now()): Goal {
    return this.transaction(() => {
      const goal = this.get(goalId);

      if (!goal) {
        throw new GoalNotFoundError();
      }

      if (goal.state === "cancelled") {
        return goal;
      }

      if (goal.plannerJobId) {
        const job = z
          .object({ state: z.string(), version: z.number().int() })
          .parse(this.db.prepare("SELECT state, version FROM jobs WHERE id = ?").get(goal.plannerJobId));

        if (job.state === "queued") {
          this.moveJob(goal.plannerJobId, job.state, job.version, "stopped", now);
        }
      }

      this.db.prepare("UPDATE goals SET state = 'cancelled', updated_at = ? WHERE id = ?").run(now, goalId);

      if (goal.design) {
        new DesignStore(this.db).remove(goalId);
      }

      return this.get(goalId)!;
    });
  }

  private plannerJob(id: string): { state: string; version: number } {
    return z
      .object({ state: z.string(), version: z.number().int() })
      .parse(this.db.prepare("SELECT state, version FROM jobs WHERE id = ?").get(id));
  }

  private touch(goalId: string, now: number): void {
    this.db.prepare("UPDATE goals SET updated_at = ? WHERE id = ?").run(now, goalId);
  }

  private moveJob(id: string, from: string, version: number, to: string, now: number, by?: "lead"): void {
    const changed = this.db
      .prepare("UPDATE jobs SET state = ?, version = ? WHERE id = ? AND version = ? AND state = ?")
      .run(to, version + 1, id, version, from);

    if (Number(changed.changes) !== 1) {
      throw new GoalStateError("The planner job changed at the same time; try again");
    }

    this.db
      .prepare(`
      INSERT INTO job_events (job_id, sequence, type, data, created_at) VALUES (?, ?, 'state_changed', ?, ?)
    `)
      .run(id, version + 1, JSON.stringify({ from, to, ...(by ? { by } : {}) }), new Date(now).toISOString());
  }

  private insertPlannerJob(
    goal: Pick<
      z.output<typeof goalInput>,
      "repositoryId" | "title" | "description" | "provider" | "model" | "effort" | "planner"
    >,
    now: number,
    held = false,
  ): string {
    const id = randomUUID();
    this.insertJob(
      {
        id,
        repositoryId: goal.repositoryId,
        title: `Plan: ${goal.title}`.slice(0, 300),
        description: goal.description,
        // The planner's own choice when there is one, else the agent that will build the jobs.
        provider: goal.planner?.provider ?? goal.provider,
        model: goal.planner ? goal.planner.model : goal.model,
        effort: goal.planner ? goal.planner.effort : goal.effort,
        changeType: "chore",
        held,
        goalId: null,
      },
      now,
    );
    return id;
  }

  private insertJob(
    job: {
      id: string;
      repositoryId: string;
      title: string;
      description: string;
      provider: string;
      model?: string;
      effort?: string;
      changeType: string;
      held: boolean;
      goalId: string | null;
    },
    now: number,
  ): void {
    const createdAt = new Date(now).toISOString();
    this.db
      .prepare(`
      INSERT INTO jobs (id, repository_id, title, description, provider, worker_id, change_type, state, version,
        created_at, held, goal_id, model, effort)
      VALUES (?, ?, ?, ?, ?, NULL, ?, 'queued', 1, ?, ?, ?, ?, ?)
    `)
      .run(
        job.id,
        job.repositoryId,
        job.title.slice(0, 300),
        job.description,
        job.provider,
        job.changeType,
        createdAt,
        job.held ? 1 : 0,
        job.goalId,
        job.model ?? null,
        job.effort ?? null,
      );
    this.db
      .prepare(`
      INSERT INTO job_events (job_id, sequence, type, data, created_at) VALUES (?, 1, 'created', 'null', ?)
    `)
      .run(job.id, createdAt);
  }

  private transaction<T>(operation: () => T): T {
    return inTransaction(this.db, operation);
  }

  close(): void {
    this.db.close();
  }
}
