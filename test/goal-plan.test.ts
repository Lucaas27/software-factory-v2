import { expect, test } from "vitest";
import { plainWriting } from "../src/agents/plain-writing.ts";
import { discussionPrompt } from "../src/goals/new-project.ts";
import { goalPlan, plannerPrompt, planProblem } from "../src/goals/plan.ts";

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

test("a ticket says in plain words what the person gets", () => {
  const goal = { title: "Accounts", description: "d" };
  const plan = goalPlan.parse({ summary: "s", jobs: [{ title: "a" }, { title: "b", outcome: " You can sign in. " }] });

  expect(plan.jobs.map((job) => job.outcome)).toEqual(["", "You can sign in."]);
  expect(plannerPrompt(goal)).toContain('"outcome"');
  expect(plannerPrompt(goal)).toContain("An outcome is at most 500 characters.");
  expect(plannerPrompt(goal)).toContain('"1. First thing to change and where.\\n2. Next step."');
  expect(plannerPrompt(goal)).toContain("A job description is a numbered Markdown list of steps");
  expect(plannerPrompt(goal)).toContain(plainWriting);
  expect(discussionPrompt(goal)).toContain(plainWriting);
});
