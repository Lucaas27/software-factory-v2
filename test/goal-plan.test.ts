import { describe, expect, it, test } from "vitest";
import { plainWriting } from "../src/agents/plain-writing.ts";
import { discussionPrompt } from "../src/goals/new-project.ts";
import { designProblem, goalPlan, plannerPrompt, planProblem } from "../src/goals/plan.ts";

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

describe("design plans", () => {
  const goal = { title: "t", description: "d" };
  const phases = (first?: true, second?: true) => [
    { title: "a", description: "d", ...(first ? { sampleApp: first } : {}) },
    { title: "b", description: "d", ...(second ? { sampleApp: second } : {}) },
  ];
  const repository = { name: "habits", description: "Habits", private: false };

  it("needs goal 1 to be the sample-data app", () => {
    const plan = goalPlan.parse({ summary: "s", brief: "b", phases: phases() });
    expect(designProblem(plan, false)).toMatch(/first goal/);
  });

  it("needs a repository for a new product", () => {
    const plan = goalPlan.parse({ summary: "s", brief: "b", phases: phases(true) });
    expect(designProblem(plan, true)).toMatch(/repository/);
    expect(designProblem(plan, false)).toBeNull();
    expect(
      designProblem(goalPlan.parse({ summary: "s", brief: "b", phases: phases(true), repository }), true),
    ).toBeNull();
  });

  it("allows only one sample-data goal", () => {
    const plan = goalPlan.parse({ summary: "s", brief: "b", phases: phases(true, true) });
    expect(designProblem(plan, false)).toMatch(/only the first/);
  });

  it("needs a brief and phases", () => {
    expect(designProblem(goalPlan.parse({ summary: "s", phases: phases(true) }), false)).toMatch(/brief/);
    expect(designProblem(goalPlan.parse({ summary: "s", brief: "b", jobs: [{ title: "a" }] }), false)).toMatch(
      /phases/,
    );
  });

  it("refuses a sample-data flag that is not true", () => {
    expect(
      goalPlan.safeParse({
        summary: "s",
        phases: [
          { title: "a", description: "d", sampleApp: false },
          { title: "b", description: "d" },
        ],
      }).success,
    ).toBe(false);
  });

  it("lets a plan with phases name a repository, leaving the choice to the store", () => {
    expect(goalPlan.safeParse({ summary: "s", brief: "b", phases: phases(true), repository }).success).toBe(true);
  });

  it("tells a designing planner the pack folder, the screen limit and the three-question limit", () => {
    const prompt = plannerPrompt(goal, "", [], true, false, "", true, "new");
    expect(prompt).toContain("FACTORY_DESIGN_DIR");
    expect(prompt).toMatch(/5 to 7 screens/);
    expect(prompt).toMatch(/at most three questions/);
    expect(prompt).toContain('"sampleApp": true');
    expect(prompt).toMatch(/"private": false/);
    expect(prompt).toContain("FACTORY_DESIGN_VERSIONS");
    expect(prompt).toContain("There is no repository yet");
    // A product has phases, so the new-project rules that ask for a setup job do not apply.
    expect(prompt).not.toContain("The first job sets up the project");
    expect(prompt).not.toContain('"private": true');
  });

  it("tells a designing planner the page rules the factory checks", () => {
    const prompt = plannerPrompt(goal, "", [], true, false, "", true, "new");
    for (const rule of ["<style>", "inline SVG", "&amp;", "shots/", "390", "1280", "-empty.html", "backslash"]) {
      expect(prompt).toContain(rule);
    }
  });

  it("asks an existing repository's planner for a pack only when it has screens", () => {
    const prompt = plannerPrompt(goal, "", [], false, false, "", true, "existing");
    expect(prompt).toMatch(/only if this repository has screens/);
    expect(prompt).not.toContain('"repository"');
  });

  it("leaves a product without a design as it was", () => {
    const prompt = plannerPrompt(goal, "", [], false, false, "", true);
    expect(prompt).not.toContain("FACTORY_DESIGN_DIR");
    expect(prompt).not.toContain("sampleApp");
  });
});
