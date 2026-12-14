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
  expect(plannerPrompt(goal)).toContain("An outcome is at most 500 characters and notes at most 6,000.");
  expect(plannerPrompt(goal)).toContain('"1. First thing to change and where.\\n2. Next step."');
  expect(plannerPrompt(goal)).toContain("A job description is a numbered Markdown list of steps");
  expect(plannerPrompt(goal)).toContain(plainWriting);
  expect(discussionPrompt(goal)).toContain(plainWriting);
});

test("the planner keeps notes on the code, and reads them before opening files again", () => {
  const goal = { title: "Accounts", description: "d" };
  const first = plannerPrompt(goal);
  const later = plannerPrompt(goal, "Person: why?", [], false, false, '{"notes":"Sign-in is in auth.ts"}');

  expect(goalPlan.parse({ summary: "s", jobs: [{ title: "a" }] }).notes).toBe("");
  expect(first).toContain('"notes"');
  expect(first).toContain("Read this repository and the goal below");
  expect(later).not.toContain("Read this repository and the goal below");
  expect(later).toContain("Sign-in is in auth.ts");
  expect(later).toContain("Open files only when the message needs something");
});
