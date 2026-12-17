import { readFileSync } from "node:fs";
import { afterEach, expect, test } from "vitest";
import { requiredDesignFiles } from "../src/goals/design-pack.ts";
import { NEW_PROJECT_ID, type ProjectRepository } from "../src/goals/new-project.ts";
import { designMissing, goalPlan, ProductApprovalError } from "../src/goals/plan.ts";
import { CommitError, type CommitInput } from "../src/scm/github-commit.ts";
import { RepositoryCreationError } from "../src/scm/github-create.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { approveProduct, type ProductApprovalDeps } from "../src/server/product-approval.ts";
import { DesignStore } from "../src/storage/designs.ts";
import { GoalStateError } from "../src/storage/goals.ts";
import { applyDecision } from "../src/storage/lead-apply.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const stores: { close(): void }[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
  cleanLead();
});

const plan = {
  summary: "Four goals.",
  brief: "Runners keep a streak.",
  // Asked for private: a new product is public whatever the plan says.
  repository: { name: "streaks", description: "Streaks for runners", private: true },
  phases: [
    { title: "The app with sample data", description: "Every screen, from the design.", sampleApp: true },
    { title: "Log a run", description: "Saving a run." },
    { title: "The week", description: "The week view." },
    { title: "Reminders", description: "A daily nudge." },
  ],
};
// For a repository the factory has: no repository to create, and no goal 1 waiting for a look.
const existingPlan = {
  summary: plan.summary,
  brief: plan.brief,
  phases: plan.phases.map(({ sampleApp: _, ...phase }) => phase),
};
const screens = ["today.html", "log.html", "week.html", "streak.html", "settings.html"];
const page = (text: string) => new TextEncoder().encode(text);

function open() {
  const f = openLead();
  const designs = new DesignStore(f.path);
  stores.push(designs);
  const calls: string[] = [];
  const created: ProjectRepository[] = [];
  const commits: CommitInput[] = [];
  const fail: { create?: Error; commit?: Error } = {};
  const logged: string[] = [];
  const deps: ProductApprovalDeps = {
    goals: f.goals,
    designs,
    repositories: f.repositories,
    lead: f.lead,
    log: (entry) => void logged.push(entry.action),
    createRepository: async (repository) => {
      calls.push("create");
      if (fail.create) throw fail.create;
      created.push(repository);
      return { owner: "acme", name: repository.name, defaultBranch: "main" };
    },
    commit: async (input) => {
      calls.push("commit");
      if (fail.commit) throw fail.commit;
      commits.push(input);
      return { sha: "c1" };
    },
  };

  /** A product goal whose planner wrote the plan; with `screens`, it also sealed a design for it. */
  const product = (design: "new" | "existing", options: { written?: object; sealed?: boolean } = {}) => {
    const goal = f.goals.create({
      repositoryId: design === "new" ? NEW_PROJECT_ID : f.repository.id,
      title: "Streaks",
      description: "A calm habit tracker for runners",
      provider: "claude",
      product: true,
      design,
    });
    f.writePlan(goal.id, options.written ?? (design === "new" ? plan : existingPlan));
    if (options.sealed !== false) {
      const stored = f.goals.latestPlan(goal.id)!;
      for (const path of [...requiredDesignFiles, ...screens]) {
        designs.stage(
          goal.id,
          stored.jobId,
          stored.generation,
          path,
          page(path === "tokens.json" ? "{}" : "<p>Run</p>"),
        );
      }
      designs.seal(goal.id, stored.jobId, stored.generation, stored.id);
    }
    return goal;
  };

  return { ...f, designs, deps, calls, created, commits, fail, logged, product };
}

test("a new product: a public repository with the lead on, the design committed, then its goals", async () => {
  const f = open();
  const goal = f.product("new");
  let atCommit: { repositoryId?: string; lead?: boolean; delivery?: string | null } = {};
  const commit = f.deps.commit;
  f.deps.commit = async (input) => {
    const repositoryId = f.goals.get(goal.id)?.repositoryId;
    const repository = f.repositories.get(repositoryId!);
    atCommit = { repositoryId, lead: repository?.lead, delivery: repository?.deliveryMode };
    return commit(input);
  };

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(f.created).toEqual([{ name: "streaks", description: "Streaks for runners", private: false }]);
  const repository = f.repositories.list().find((one) => one.name === "streaks")!;
  expect(repository).toMatchObject({ provider: "github", owner: "acme", lead: true, deliveryMode: "auto_merge" });
  // Saved before the commit, so a retry does not create the repository again.
  expect(atCommit).toEqual({ repositoryId: repository.id, lead: true, delivery: "auto_merge" });
  expect(f.commits).toHaveLength(1);
  expect(f.commits[0]).toMatchObject({
    owner: "acme",
    name: "streaks",
    branch: "main",
    message: "docs: add the approved design",
  });
  expect(f.commits[0]!.files.map((file) => file.path)).toEqual(
    [...requiredDesignFiles, ...screens].map((path) => `design/${path}`).sort(),
  );
  expect(result).toEqual({ goalIds: expect.any(Array), repository: { owner: "acme", name: "streaks" } });
  expect(result.goalIds).toHaveLength(4);
  expect(f.goals.get(goal.id)).toMatchObject({ state: "approved", repositoryId: repository.id });
  expect(f.goals.get(result.goalIds[0]!)?.lookCheck).toBe(true);
  expect(f.designs.latest(goal.id)).toBeNull();
  expect(f.logged).toEqual(["repository.created", "goal.approved"]);
});

test("a retry after the commit failed carries on from the saved repository", async () => {
  const f = open();
  const goal = f.product("new");
  f.fail.commit = new CommitError("GitHub could not save the files (500). Try again.");

  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(plan))).rejects.toThrow(
    new ProductApprovalError(
      "GitHub refused the commit to main, so nothing was approved. GitHub could not save the files (500). Try again.",
    ),
  );
  expect(f.goals.get(goal.id)?.state).toBe("draft");
  expect(f.goals.get(goal.id)?.repositoryId).not.toBe(NEW_PROJECT_ID);
  expect(f.designs.latest(goal.id)).toBe(1);

  delete f.fail.commit;
  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(f.calls).toEqual(["create", "commit", "commit"]);
  expect(result.repository).toEqual({ owner: "acme", name: "streaks" });
  expect(f.goals.get(goal.id)?.state).toBe("approved");
  expect(f.designs.latest(goal.id)).toBeNull();
});

test("Approve tapped twice approves once: the second is refused while the first waits for GitHub", async () => {
  const f = open();
  const goal = f.product("new");
  let finish: () => void = () => {};
  const slow = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const create = f.deps.createRepository;
  f.deps.createRepository = async (repository) => {
    await slow;
    return create(repository);
  };

  const first = approveProduct(f.deps, goal.id, goalPlan.parse(plan));
  const second = approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  await expect(second).rejects.toThrow(new ProductApprovalError("This is already being approved."));
  finish();
  await first;
  expect(f.calls).toEqual(["create", "commit"]);
  expect(f.goals.get(goal.id)?.state).toBe("approved");
});

test("a failed approval can be tried again at once", async () => {
  const f = open();
  const goal = f.product("new");
  f.fail.create = new RepositoryCreationError("GitHub could not create the repository (500). Try again.");
  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(plan))).rejects.toBeInstanceOf(RepositoryCreationError);
  delete f.fail.create;

  await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(f.goals.get(goal.id)?.state).toBe("approved");
});

test("a repository that could not be created changes nothing", async () => {
  const f = open();
  const goal = f.product("new");
  const before = f.repositories.list().length;
  f.fail.create = new RepositoryCreationError("GitHub could not create the repository (500). Try again.");

  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(plan))).rejects.toBeInstanceOf(RepositoryCreationError);

  expect(f.repositories.list()).toHaveLength(before);
  expect(f.goals.get(goal.id)).toMatchObject({ state: "draft", repositoryId: NEW_PROJECT_ID });
  expect(f.designs.latest(goal.id)).toBe(1);
  expect(f.calls).toEqual(["create"]);
});

test("a new product whose newest plan has no design is not approved", async () => {
  const f = open();
  const goal = f.product("new", { sealed: false });

  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(plan))).rejects.toThrow(designMissing);
  expect(f.calls).toEqual([]);
  expect(f.goals.get(goal.id)?.state).toBe("draft");
});

test("a plan the goals would refuse is refused before anything is created", async () => {
  const f = open();
  const goal = f.product("new");
  const wrong = { ...plan, phases: plan.phases.map(({ sampleApp: _, ...phase }) => phase) };

  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(wrong))).rejects.toBeInstanceOf(GoalStateError);
  expect(f.calls).toEqual([]);
});

test("an existing repository gets the design on its default branch, then the goals", async () => {
  const f = open();
  const goal = f.product("existing");

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(existingPlan));

  expect(f.calls).toEqual(["commit"]);
  // On the default branch itself: a pull request nothing merges would leave goal 1 without design/.
  expect(f.commits[0]).toMatchObject({
    owner: "acme",
    name: "shop",
    branch: "main",
    message: "docs: add the approved design",
  });
  expect(f.commits[0]!.files).toHaveLength(requiredDesignFiles.length + screens.length);
  expect(result).toEqual({ goalIds: expect.any(Array), designBranch: "main" });
  expect(result.goalIds).toHaveLength(4);
  expect(f.goals.get(result.goalIds[0]!)?.description).toContain("Build to the approved design in `design/`.");
  // The look before goal 2 is for new products only.
  expect(f.goals.get(result.goalIds[0]!)?.lookCheck).toBeUndefined();
  expect(f.designs.latest(goal.id)).toBeNull();
});

test("an existing repository's plan that marks a sample-data goal is refused before anything is committed", async () => {
  const f = open();
  const goal = f.product("existing");
  const { repository: _, ...marked } = plan;

  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(marked))).rejects.toThrow(/sampleApp/);
  expect(f.calls).toEqual([]);
  expect(f.goals.get(goal.id)?.state).toBe("draft");
});

test("GitHub refusing the commit to an existing repository's default branch approves nothing", async () => {
  const f = open();
  const goal = f.product("existing");
  // What a protected branch answers to a ref update that skips a pull request.
  f.fail.commit = new CommitError('GitHub would not update "main" (422). A protected branch refuses this.');

  const refused = approveProduct(f.deps, goal.id, goalPlan.parse(existingPlan));

  await expect(refused).rejects.toBeInstanceOf(ProductApprovalError);
  await expect(refused).rejects.toThrow("GitHub refused the commit to main, so nothing was approved.");
  expect(f.calls).toEqual(["commit"]);
  expect(f.goals.get(goal.id)?.state).toBe("draft");
  expect(f.goals.childrenOf(goal.id)).toEqual([]);
  expect(f.designs.latest(goal.id)).toBe(1);
  expect(f.logged).toEqual([]);
});

test("an existing repository whose newest plan came without a design commits nothing and checks no look", async () => {
  const f = open();
  const { repository: _, ...brief } = plan;
  const phases = brief.phases.map(({ sampleApp: _, ...phase }) => phase);
  // Version 1 was sealed with the first plan; the newer plan's pack was refused, so it has none.
  const goal = f.product("existing");
  f.writePlan(goal.id, { ...brief, phases });
  expect(f.designs.latest(goal.id)).toBe(1);

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse({ ...brief, phases }));

  expect(f.calls).toEqual([]);
  expect(result.goalIds).toHaveLength(4);
  expect(f.goals.get(result.goalIds[0]!)?.lookCheck).toBeUndefined();
  expect(f.goals.get(result.goalIds[0]!)?.description).not.toContain("design/");
});

test("an existing repository without a design only gets its goals", async () => {
  const f = open();
  const { repository: _, ...brief } = plan;
  const phases = brief.phases.map(({ sampleApp: _, ...phase }) => phase);
  const goal = f.product("existing", { written: { ...brief, phases }, sealed: false });

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse({ ...brief, phases }));

  expect(f.calls).toEqual([]);
  expect(result.goalIds).toHaveLength(4);
  expect(f.goals.get(goal.id)?.state).toBe("approved");
});

test("the lead cannot approve a product: its apply path refuses, and it never reaches the approval", () => {
  const f = open();
  // In a repository the lead looks after; a new product has none until it is approved.
  const goal = f.product("existing");
  const stored = f.goals.latestPlan(goal.id)!;
  const run = f.lead.queueRun({
    subject: { goalId: goal.id },
    kind: "plan",
    version: f.jobs.get(goal.plannerJobId!)!.version,
    generation: stored.generation,
    material: { title: "t", small: false, sections: [] },
  })!;
  f.lead.report(run, {
    action: "approve",
    reason: "Looks good.",
    stops: { release: false, spending: false, access: false, data_deletion: false, product_change: false },
  });

  expect(applyDecision(f.db, run, { headSha: null, matches: [], checks: "passed", failed: [] }, f.clock.now)).toBe(
    "asked",
  );
  expect(f.goals.get(goal.id)?.state).toBe("draft");
  expect(f.calls).toEqual([]);
  for (const file of ["src/storage/lead-apply.ts", "src/server/lead-round.ts"]) {
    expect(readFileSync(file, "utf8")).not.toContain("product-approval");
  }
});

/** The dashboard's API over the same stores, approving with the fakes above. */
function dashboard(f: ReturnType<typeof open>) {
  const workers = new WorkerCredentialStore(f.path);
  stores.push(workers);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs: f.jobs,
    repositories: f.repositories,
    workers,
    settings: f.settings,
    goals: f.goals,
    designs: f.designs,
    lead: f.lead,
    isIdempotencyConflict: () => false,
    projects: {
      create: f.deps.createRepository,
      commit: f.deps.commit,
    },
  });

  return (goalId: string, body: object) =>
    admin(
      "approveGoal",
      new Request(`https://f.example/api/v1/goals/${goalId}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { id: goalId },
    );
}

test("the dashboard approves a design the same way", async () => {
  const f = open();
  const goal = f.product("new");

  const response = await dashboard(f)(goal.id, { plan });

  expect(response.status).toBe(200);
  expect(((await response.json()) as { goalIds: string[] }).goalIds).toHaveLength(4);
  expect(f.created).toEqual([{ name: "streaks", description: "Streaks for runners", private: false }]);
  expect(f.calls).toEqual(["create", "commit"]);
  expect(f.designs.latest(goal.id)).toBeNull();
});

test("the dashboard refuses a new product whose design is missing, in the same words", async () => {
  const f = open();
  const goal = f.product("new", { sealed: false });

  const response = await dashboard(f)(goal.id, { plan });

  expect(response.status).toBe(409);
  expect(JSON.stringify(await response.json())).toContain(designMissing);
  expect(f.calls).toEqual([]);
});

test("the dashboard says in plain words when the design could not be committed", async () => {
  const f = open();
  const goal = f.product("new");
  f.fail.commit = new CommitError("GitHub could not save the files (500). Try again.");

  const response = await dashboard(f)(goal.id, { plan });

  expect(response.status).toBe(409);
  expect(JSON.stringify(await response.json())).toContain("GitHub could not save the files (500). Try again.");
  expect(f.goals.get(goal.id)?.state).toBe("draft");
});
