import { expect, test } from "vitest";
import { goalPlan, planProblem } from "../src/goals/plan.ts";

test("a plan is validated: positions, duplicates, loops and size", () => {
  const job = (dependsOn: number[] = []) => ({ title: "Do it", dependsOn });
  expect(goalPlan.parse({ summary: "s", jobs: [job(), job([0]), job([0, 1])] }).jobs[2]).toMatchObject({
    changeType: "feat",
    acceptanceCriteria: [],
    description: "",
  });
  for (const jobs of [[job([1]), job([0])], [job([0])], [job([3])], [job(), job([0, 0])], []]) {
    const result = goalPlan.safeParse({ summary: "s", jobs });
    expect(result.success).toBe(false);
  }
  const looped = goalPlan.safeParse({ summary: "s", jobs: [job([2]), job([0]), job([1])] });
  expect(looped.success || planProblem(looped.error)).toContain("loop");
  expect(goalPlan.safeParse({ summary: "s", jobs: Array.from({ length: 31 }, () => job()) }).success).toBe(false);
});
