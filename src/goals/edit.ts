import type { GoalPlan } from "./plan.ts";

// Edits the person makes to a plan before approving it. Dependencies point at jobs by position, so moving or
// removing a job renumbers every dependency that points past it.

type Jobs = GoalPlan["jobs"];

function remap(jobs: Jobs, order: number[]): Jobs {
  // order[newIndex] = oldIndex
  const position = new Map(order.map((oldIndex, newIndex) => [oldIndex, newIndex]));

  return order.map((oldIndex) => {
    const job = jobs[oldIndex];
    return {
      ...job,
      dependsOn: job.dependsOn.flatMap((dependency) => {
        const next = position.get(dependency);
        return next === undefined ? [] : [next];
      }),
    };
  });
}

export function moveJob(plan: GoalPlan, from: number, to: number): GoalPlan {
  if (from === to || from < 0 || to < 0 || from >= plan.jobs.length || to >= plan.jobs.length) {
    return plan;
  }

  const order = plan.jobs.map((_, index) => index);
  const [moved] = order.splice(from, 1);
  order.splice(to, 0, moved);

  return { ...plan, jobs: remap(plan.jobs, order) };
}

export function removeJob(plan: GoalPlan, index: number): GoalPlan {
  if (index < 0 || index >= plan.jobs.length || plan.jobs.length === 1) {
    return plan;
  }

  return {
    ...plan,
    jobs: remap(
      plan.jobs,
      plan.jobs.map((_, at) => at).filter((at) => at !== index),
    ),
  };
}

export function toggleDependency(plan: GoalPlan, index: number, dependency: number): GoalPlan {
  if (index === dependency) {
    return plan;
  }

  return {
    ...plan,
    jobs: plan.jobs.map((job, at) =>
      at !== index
        ? job
        : {
            ...job,
            dependsOn: job.dependsOn.includes(dependency)
              ? job.dependsOn.filter((value) => value !== dependency)
              : [...job.dependsOn, dependency].sort((left, right) => left - right),
          },
    ),
  };
}

export function updateJob(plan: GoalPlan, index: number, change: Partial<Jobs[number]>): GoalPlan {
  return { ...plan, jobs: plan.jobs.map((job, at) => (at === index ? { ...job, ...change } : job)) };
}
