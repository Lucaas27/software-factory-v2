import { describe, expect, it } from "vitest";
import { moveJob, removeJob, toggleDependency } from "../src/goals/edit.ts";
import { goalPlan, type GoalPlan } from "../src/goals/plan.ts";

const plan: GoalPlan = goalPlan.parse({
  summary: "Three steps",
  jobs: [
    { title: "A" },
    { title: "B", dependsOn: [0] },
    { title: "C", dependsOn: [0, 1] },
  ],
});

describe("plan edits", () => {
  it("renumbers dependencies when a job moves", () => {
    const moved = moveJob(plan, 2, 0);
    expect(moved.jobs.map((job) => job.title)).toEqual(["C", "A", "B"]);
    expect(moved.jobs.map((job) => job.dependsOn)).toEqual([[1, 2], [], [1]]);
    expect(goalPlan.safeParse(moved).success).toBe(true);
  });

  it("drops dependencies on a removed job and renumbers the rest", () => {
    const removed = removeJob(plan, 0);
    expect(removed.jobs.map((job) => job.title)).toEqual(["B", "C"]);
    expect(removed.jobs.map((job) => job.dependsOn)).toEqual([[], [0]]);
    expect(removeJob(goalPlan.parse({ summary: "x", jobs: [{ title: "only" }] }), 0).jobs).toHaveLength(1);
  });

  it("toggles a dependency on and off", () => {
    expect(toggleDependency(plan, 2, 1).jobs[2].dependsOn).toEqual([0]);
    expect(toggleDependency(plan, 0, 2).jobs[0].dependsOn).toEqual([2]);
    expect(goalPlan.safeParse(toggleDependency(plan, 0, 2)).success).toBe(false);
    expect(toggleDependency(plan, 1, 1)).toBe(plan);
  });
});
