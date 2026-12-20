import { describe, expect, it, test } from "vitest";
import { plainWriting } from "../src/agents/plain-writing.ts";
import { designPackProblem } from "../src/goals/design-pack.ts";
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

  it("needs a new product's goal 1 to be the sample-data app", () => {
    const plan = goalPlan.parse({ summary: "s", brief: "b", phases: phases(), repository });
    expect(designProblem(plan, true)).toMatch(/first goal/);
  });

  it("needs no sample-data goal for an existing repository, and refuses one on any goal", () => {
    expect(designProblem(goalPlan.parse({ summary: "s", brief: "b", phases: phases() }), false)).toBeNull();
    for (const marked of [phases(true), phases(undefined, true)]) {
      expect(designProblem(goalPlan.parse({ summary: "s", brief: "b", phases: marked }), false)).toMatch(
        /existing repository.*sampleApp/,
      );
    }
  });

  it("needs a repository for a new product", () => {
    const plan = goalPlan.parse({ summary: "s", brief: "b", phases: phases(true) });
    expect(designProblem(plan, true)).toMatch(/repository/);
    expect(
      designProblem(goalPlan.parse({ summary: "s", brief: "b", phases: phases(true), repository }), true),
    ).toBeNull();
  });

  it("allows only one sample-data goal", () => {
    const plan = goalPlan.parse({ summary: "s", brief: "b", phases: phases(true, true), repository });
    expect(designProblem(plan, true)).toMatch(/only the first/);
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

  it("asks a new product's planner for the product's name, and lets a reply change it", () => {
    const prompt = plannerPrompt(goal, "", [], true, false, "", true, "new");
    expect(prompt).toContain('"displayName"');
    expect(prompt).toMatch(/asks for a new name/);
  });

  it("tells a designing planner to change only what the person asked for", () => {
    const prompt = plannerPrompt(goal, "", [], true, false, "", true, "new");
    expect(prompt).toMatch(/change only what the person asked for/);
  });

  it("takes a product name on one line of at most 30 characters", () => {
    const parse = (displayName: string) =>
      goalPlan.safeParse({ summary: "s", brief: "b", phases: phases(true), repository: { ...repository, displayName } })
        .success;
    expect(parse("Sidequest")).toBe(true);
    expect(parse("A".repeat(31))).toBe(false);
    expect(parse("Side\nquest")).toBe(false);
    expect(parse("  ")).toBe(false);
  });

  it("tells a designing planner the page rules the factory checks", () => {
    const prompt = plannerPrompt(goal, "", [], true, false, "", true, "new");
    for (const rule of ["<style>", "inline SVG", "&amp;", "shots/", "390", "1280", "-empty.html", "backslash"]) {
      expect(prompt).toContain(rule);
    }
  });

  it("tells a new product's planner that the pack is expected, and what the checker refuses anywhere", () => {
    const prompt = plannerPrompt(goal, "", [], true, false, "", true, "new");
    expect(prompt).toContain("not project files: it is expected");
    expect(prompt).toContain("javascript: or data:text/html anywhere");
    expect(prompt).toContain("in any attribute");
    expect(prompt).toContain("leave xmlns off <svg>");
  });

  it("describes pages the pack checker accepts", () => {
    const page = (body: string) =>
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Habits</title>` +
      `<style>body { font: 17px system-ui; margin: 0 } .card { border-radius: 16px }</style></head>` +
      `<body>${body}</body></html>`;
    const icon =
      '<svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h16" stroke="currentColor"/></svg>';
    const files = [
      { path: "index.html", text: page('<a href="home.html">Home</a>') },
      {
        path: "home.html",
        text: page(
          `<nav>${icon} Walks &amp; runs</nav><div class="card">5 km&nbsp;today</div>` +
            '<p><a href="home-empty.html">Empty</a> <a href="home-loading.html">Loading</a> ' +
            '<a href="home-error.html">Error</a> <a href="index.html">Back</a></p>',
        ),
      },
      { path: "brief.md", text: "# Brief\n" },
      { path: "flow.md", text: "```mermaid\nflowchart LR\n  index --> home\n```\n" },
      { path: "style.md", text: "# Style\n" },
      { path: "tokens.json", text: '{"color": {"accent": "#ff385c"}}' },
    ].map((file) => ({ path: file.path, bytes: new TextEncoder().encode(file.text) }));

    expect(designPackProblem(files)).toBeNull();
    // The usual way to write an icon is refused, which is why the prompt asks to leave xmlns off.
    const withNamespace = page('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(
      designPackProblem([...files.slice(1), { path: "index.html", bytes: new TextEncoder().encode(withNamespace) }]),
    ).toMatch(/outside address/);
  });

  it("asks an existing repository's planner for a pack only when it has screens", () => {
    const prompt = plannerPrompt(goal, "", [], false, false, "", true, "existing");
    expect(prompt).toMatch(/only if this repository has screens/);
    expect(prompt).not.toContain('"repository"');
  });

  it("tells only a new product's planner that goal 1 is the real app with sample data", () => {
    const existing = plannerPrompt(goal, "", [], false, false, "", true, "existing");
    expect(existing).not.toContain("real app with sample data");
    expect(existing).not.toContain('"sampleApp": true');
    expect(existing).toContain('Mark no phase with "sampleApp"');
    expect(plannerPrompt(goal, "", [], true, false, "", true, "new")).toContain("real app with sample data");
  });

  it("leaves a product without a design as it was", () => {
    const prompt = plannerPrompt(goal, "", [], false, false, "", true);
    expect(prompt).not.toContain("FACTORY_DESIGN_DIR");
    expect(prompt).not.toContain("sampleApp");
  });
});
