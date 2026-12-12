import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { GoalSummary } from "../src/components/dashboard/api";
import { ActiveGoals, waitingPlannerJobs } from "../src/components/goals/goal-cards";

const goal = (id: string, title: string, extra: Partial<GoalSummary>): GoalSummary =>
  ({
    id,
    title,
    repositoryId: "r",
    state: "draft",
    progress: "waiting",
    jobs: { total: 0, done: 0, ready: 0 },
    archived: false,
    ...extra,
  }) as GoalSummary;
const of = (phase: number) => ({ id: "p", title: "Big goal", phase, of: 3 });

test("a split goal is one card that lists its phases in order, finished ones included", () => {
  // The list arrives newest first.
  const goals = [
    goal("c", "Third step", { parent: of(3) }),
    goal("b", "Second step", { parent: of(2), progress: "plan_ready" }),
    goal("a", "First step", { parent: of(1), progress: "done", state: "approved" }),
    goal("p", "Big goal", { progress: "running", state: "approved", phases: { total: 3, done: 1 } }),
    goal("x", "Small goal", { progress: "running", state: "approved" }),
  ];
  const html = renderToStaticMarkup(<ActiveGoals goals={goals} repositories={[]} onChanged={() => {}} />);
  const at = (text: string) => html.indexOf(text);

  expect(at("Big goal")).toBeLessThan(at("First step"));
  expect(at("First step")).toBeLessThan(at("Second step"));
  expect(at("Second step")).toBeLessThan(at("Third step"));
  for (const id of ["a", "b", "c", "p", "x"]) expect(html).toContain(`href="/goals/${id}"`);
  expect(html).toContain("1 of 3 phases done");
  expect(html).toMatch(/aria-current="step"[^>]*href="\/goals\/b"|href="\/goals\/b"[^>]*aria-current="step"/);
  expect(html).not.toContain("the plan needs your approval");
  expect(html).not.toContain("Show 1 finished");
});

test("a phase whose split goal is not listed still shows as its own card", () => {
  const html = renderToStaticMarkup(
    <ActiveGoals goals={[goal("c", "Lone step", { parent: of(3) })]} repositories={[]} onChanged={() => {}} />,
  );
  expect(html).toContain("Lone step");
});

test("a goal that is still planning does not ask for approval", () => {
  const render = (progress: GoalSummary["progress"]) =>
    renderToStaticMarkup(
      <ActiveGoals goals={[goal("g", "One", { progress })]} repositories={[]} onChanged={() => {}} />,
    );
  expect(render("planning")).toContain("No jobs yet: the planner is working");
  expect(render("planning")).not.toContain("needs your approval");
  expect(render("plan_failed")).toContain("No jobs yet: planning failed");
  expect(render("plan_ready")).toContain("No jobs yet: the plan needs your approval");
});

test("only the planner jobs of waiting phases are kept off the board", () => {
  const goals = [
    goal("a", "First", { progress: "plan_ready", plannerJobId: "job-a" }),
    goal("b", "Second", { progress: "waiting", plannerJobId: "job-b" }),
  ];
  expect([...waitingPlannerJobs(goals)]).toEqual(["job-b"]);
});

test("the goals section can be folded", () => {
  const html = renderToStaticMarkup(
    <ActiveGoals goals={[goal("g", "One", {})]} repositories={[]} onChanged={() => {}} />,
  );
  expect(html).toMatch(/<button[^>]*aria-expanded="true"/);
});

test("a split goal takes the whole row, ahead of smaller goals, with its phases in columns", () => {
  const goals = [
    goal("x", "Small goal", { progress: "running", state: "approved" }),
    goal("a", "First step", { parent: of(1), progress: "needs_review" }),
    goal("p", "Big goal", { progress: "running", state: "approved", phases: { total: 1, done: 0 } }),
  ];
  const html = renderToStaticMarkup(<ActiveGoals goals={goals} repositories={[]} onChanged={() => {}} />);

  expect(html).toMatch(/<div class="[^"]*col-span-full[^"]*">.*Big goal/);
  expect(html.indexOf("Big goal")).toBeLessThan(html.indexOf("Small goal"));
  expect(html).toMatch(/<ol class="[^"]*lg:columns-2/);
  // A status is never broken over several lines.
  expect(html).toMatch(/class="[^"]*whitespace-nowrap[^"]*">Needs your review/);
});
