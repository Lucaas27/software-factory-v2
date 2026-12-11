import { z } from "zod";
import { changeType } from "../delivery/conventional.ts";

// What a planner agent returns for a goal: a short summary and an ordered list of jobs. Dependencies point at other
// jobs in the same list by their position (0 is the first job). Loaded by the worker, so keep it type-strip safe.

export const maxPlanJobs = 12;

export const plannedJob = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(20_000).default(""),
  changeType: changeType.default("feat"),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(10).default([]),
  dependsOn: z.array(z.number().int().min(0).max(maxPlanJobs - 1)).max(maxPlanJobs - 1).default([]),
}).strict();

export const goalPlan = z.object({
  summary: z.string().trim().min(1).max(2_000),
  jobs: z.array(plannedJob).min(1).max(maxPlanJobs),
}).strict().superRefine((plan, context) => {
  plan.jobs.forEach((job, index) => {
    for (const dependency of job.dependsOn) {
      if (dependency >= plan.jobs.length || dependency === index) {
        context.addIssue({ code: "custom", path: ["jobs", index, "dependsOn"], message: "Unknown dependency" });
      }
    }

    if (new Set(job.dependsOn).size !== job.dependsOn.length) {
      context.addIssue({ code: "custom", path: ["jobs", index, "dependsOn"], message: "Listed twice" });
    }
  });

  if (hasCycle(plan.jobs.map((job) => job.dependsOn))) {
    context.addIssue({ code: "custom", path: ["jobs"], message: "The jobs depend on each other in a loop" });
  }
});

export type GoalPlan = z.output<typeof goalPlan>;

function hasCycle(edges: readonly (readonly number[])[]): boolean {
  const state = edges.map(() => 0);
  const visit = (node: number): boolean => {
    if (state[node] === 1) {
      return true;
    }
    if (state[node] === 2) {
      return false;
    }
    state[node] = 1;
    const cyclic = (edges[node] ?? []).some((next) => next < edges.length && visit(next));
    state[node] = 2;
    return cyclic;
  };

  return edges.some((_, node) => visit(node));
}

/** Plain words for the first problem with a plan, to tell the agent or the person what to fix. */
export function planProblem(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.join(".") || "plan"}: ${issue.message}` : "The plan is not valid";
}

export function plannerPrompt(goal: { title: string; description: string }, conversation = ""): string {
  return [
    "You are planning, not building. Read this repository and the goal below, then split the goal into a short list "
      + `of jobs (1 to ${maxPlanJobs}) that other agents will build one at a time, each as its own pull request.`,
    "Do not change, commit or push anything. Only read the code and write the plan file.",
    "Write the plan as JSON to the file named in the FACTORY_PLAN_FILE environment variable, in this shape:",
    JSON.stringify({
      summary: "One paragraph in plain words: what will be built and in what order.",
      jobs: [{
        title: "Short imperative title",
        description: "What to change and where, enough for another agent to start.",
        changeType: "feat",
        acceptanceCriteria: ["A check a person can verify"],
        dependsOn: [],
      }],
    }, null, 2),
    "changeType is one of feat, fix, perf, refactor, docs, test, build, ci, chore, style. dependsOn lists the "
      + "positions (0 is the first job) of jobs that must be done first. Keep each job small enough for one review. "
      + "No loops between jobs.",
    `# Goal: ${goal.title}`,
    goal.description,
    conversation && `# Conversation with the person so far\n\n${conversation}\n\nWrite a new full plan that takes `
      + "the person's latest message into account. Your summary is shown to them as your reply, so answer them "
      + "there in plain words.",
  ].filter(Boolean).join("\n\n");
}
