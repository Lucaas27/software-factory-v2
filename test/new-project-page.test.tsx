import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { approveGoal } from "../src/components/dashboard/api";
import { ProjectRepositoryCard } from "../src/components/goals/project-repository";
import { removeJob } from "../src/goals/edit";
import { goalPlan } from "../src/goals/plan";

const repository = { name: "side-quest", description: "Track side quests", private: true, web: false, mobile: true };

test("the plan shows the repository that approving will create, private unless changed", () => {
  const output = renderToStaticMarkup(<ProjectRepositoryCard repository={repository} onChange={() => {}} />);

  expect(output).toContain("side-quest");
  expect(output).toContain("Track side quests");
  expect(output).toContain("Approving creates this repository on GitHub");
  expect(output).toMatch(/type="checkbox"[^>]*checked/);
});

test("editing the jobs keeps the repository", () => {
  const plan = goalPlan.parse({ summary: "s", repository, jobs: [{ title: "Set up" }, { title: "Next" }] });

  expect(removeJob(plan, 1).repository).toEqual(repository);
});

test("the reason a repository was not created reaches the person", async () => {
  const message = "You already have a repository with that name. Change the name and approve again.";
  vi.stubGlobal("fetch", async () =>
    Response.json({ error: { code: "repository_not_created", message } }, { status: 409 }),
  );

  await expect(
    approveGoal("goal", goalPlan.parse({ summary: "s", repository, jobs: [{ title: "Set up" }] }), false),
  ).rejects.toThrow(message);
  vi.unstubAllGlobals();
});
