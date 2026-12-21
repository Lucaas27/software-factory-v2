import { readFileSync } from "node:fs";
import { afterEach, expect, test } from "vitest";
import { requiredDesignFiles } from "../src/goals/design-pack.ts";
import { NEW_PROJECT_ID, type ProjectRepository } from "../src/goals/new-project.ts";
import { designMissing, goalPlan, ProductApprovalError } from "../src/goals/plan.ts";
import { ExpoProjectError } from "../src/releases/expo-project.ts";
import { CommitError, type CommitInput } from "../src/scm/github-commit.ts";
import { RepositoryCreationError } from "../src/scm/github-create.ts";
import { ActionsSecretError, WorkflowNotFoundError } from "../src/scm/github-secrets.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import {
  approveProduct,
  copySharedSecretsToApps,
  githubApp,
  githubProjects,
  type ProductApp,
  type ProductApprovalDeps,
} from "../src/server/product-approval.ts";
import { DesignStore } from "../src/storage/designs.ts";
import { GoalStateError } from "../src/storage/goals.ts";
import { applyDecision } from "../src/storage/lead-apply.ts";
import type { TokenName } from "../src/storage/tokens.ts";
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
  const marked: string[] = [];
  const phones: boolean[] = [];
  const auditLog: { action: string; summary: string }[] = [];
  const deps: ProductApprovalDeps = {
    goals: f.goals,
    designs,
    repositories: f.repositories,
    lead: f.lead,
    apps: {
      markApp: (id, options) => {
        marked.push(id);
        phones.push(options?.phone !== false);
      },
    },
    log: (entry) => {
      logged.push(entry.action);
      auditLog.push({ action: entry.action, summary: entry.summary });
    },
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

  return { ...f, designs, deps, calls, created, commits, fail, logged, marked, phones, product, auditLog };
}

const expoId = "1234abcd-0000-4000-8000-000000000000";

/** Fakes for what a new product's app needs: shared secrets, the template, GitHub's secrets and workflow calls. */
function withApp(f: ReturnType<typeof open>, set: Partial<Record<TokenName, string>> = {}) {
  const values: Partial<Record<TokenName, string>> = {
    cloudflare: "cf-secret-value",
    expo: "expo-secret-value",
    resend: "resend-secret-value",
    ...set,
  };
  const state = {
    scopes: ["repo", "workflow"] as string[] | undefined,
    scopeChecks: 0,
    puts: [] as { owner: string; name: string; secrets: Record<string, string> }[],
    dispatched: [] as { owner: string; name: string; workflow: string; ref: string }[],
    failDispatches: [] as Error[],
    renders: [] as {
      owner: string;
      name: string;
      displayName: string;
      web: boolean;
      mobile: boolean;
      expo?: { owner: string; projectId: string };
    }[],
    expoSlugs: [] as string[],
    failExpo: null as Error | null,
    failPut: null as Error | null,
    failDispatch: null as Error | null,
  };
  const app: ProductApp = {
    shared: {
      missing: (needed = ["cloudflare", "expo"] as TokenName[]) => needed.filter((name) => values[name] === undefined),
      read: (name) => values[name],
    },
    scopes: async () => {
      f.calls.push("scopes");
      state.scopeChecks += 1;
      return state.scopes;
    },
    appFiles: async (input) => {
      f.calls.push("render");
      state.renders.push(input);
      return [
        { path: ".github/workflows/staging.yml", bytes: page("name: staging") },
        { path: "README.md", bytes: page("template readme") },
        // The template ships no design/, but a design path must win if it ever does.
        { path: "design/index.html", bytes: page("template placeholder") },
      ];
    },
    putSecrets: async (input) => {
      f.calls.push("putSecrets");
      if (state.failPut) throw state.failPut;
      state.puts.push(input);
    },
    dispatch: async (input) => {
      f.calls.push("dispatch");
      if (state.failDispatches.length > 0) throw state.failDispatches.shift();
      if (state.failDispatch) throw state.failDispatch;
      state.dispatched.push(input);
    },
    expoProject: async (slug) => {
      f.calls.push("expo");
      if (state.failExpo) throw state.failExpo;
      state.expoSlugs.push(slug);
      return { owner: "acme-expo", projectId: expoId };
    },
    playbook: async () => "App rules.",
  };
  f.deps.app = app;
  return state;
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

  expect(f.created).toEqual([
    { name: "streaks", description: "Streaks for runners", private: false, web: true, mobile: true },
  ]);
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
  expect(f.created).toEqual([
    { name: "streaks", description: "Streaks for runners", private: false, web: true, mobile: true },
  ]);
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

// The app template: new products only.

test("a new product with a missing shared secret is refused before anything is created", async () => {
  const f = open();
  const state = withApp(f, { expo: undefined });
  const goal = f.product("new");

  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(plan))).rejects.toThrow(
    new ProductApprovalError("Add the Expo token in Settings → Shared by every app, then approve."),
  );

  expect(f.calls).toEqual([]);
  expect(state.scopeChecks).toBe(0);
  expect(f.goals.get(goal.id)?.repositoryId).toBe(NEW_PROJECT_ID);
  expect(f.goals.get(goal.id)?.state).toBe("draft");
});

test("a web-only product needs no Expo token, and is marked as having no phone app", async () => {
  const f = open();
  withApp(f, { expo: undefined });
  const webOnly = { ...plan, repository: { ...plan.repository, mobile: false } };
  const goal = f.product("new", { written: webOnly });

  await approveProduct(f.deps, goal.id, goalPlan.parse(webOnly));

  expect(f.phones).toEqual([false]);
});

test("a product with a phone app is still refused without the Expo token, and is marked with a phone app", async () => {
  const f = open();
  withApp(f);
  const goal = f.product("new");
  await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(f.phones).toEqual([true]);
});

test("both missing secrets are named", async () => {
  const f = open();
  withApp(f, { cloudflare: undefined, expo: undefined });
  const goal = f.product("new");

  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(plan))).rejects.toThrow(
    "Add the Cloudflare token and the Expo token in Settings → Shared by every app, then approve.",
  );
  expect(f.calls).toEqual([]);
});

test("a token without the workflow scope is refused before anything is created", async () => {
  const f = open();
  const state = withApp(f);
  state.scopes = ["repo"];
  const goal = f.product("new");

  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(plan))).rejects.toThrow(
    new ProductApprovalError(
      "GitHub's token for this account cannot change workflows. Sign out, sign in with GitHub again, then approve.",
    ),
  );
  expect(f.calls).toEqual(["scopes"]);
});

test("a token whose scopes GitHub does not list (a fine-grained token) is not refused", async () => {
  const f = open();
  const state = withApp(f);
  state.scopes = undefined;
  const goal = f.product("new");

  await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(f.goals.get(goal.id)?.state).toBe("approved");
});

test("a new product gets the template, its secrets and its staging setup, in order", async () => {
  const f = open();
  const state = withApp(f);
  const goal = f.product("new");
  // What exists when the secrets go up: the repository, saved on the goal, with the lead on and its playbook set.
  let atSecrets: object = {};
  const put = f.deps.app!.putSecrets;
  f.deps.app!.putSecrets = async (input) => {
    const saved = f.goals.get(goal.id)?.repositoryId;
    const repository = f.repositories.get(saved!);
    atSecrets = {
      saved: saved !== NEW_PROJECT_ID,
      lead: repository?.lead,
      playbook: repository?.playbook,
      commits: f.commits.length,
    };
    return put(input);
  };
  let stateAtDispatch = "";
  const dispatch = f.deps.app!.dispatch;
  f.deps.app!.dispatch = async (input) => {
    stateAtDispatch = `${f.goals.get(goal.id)?.state}/${f.commits.length}`;
    return dispatch(input);
  };

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(f.calls).toEqual(["scopes", "create", "expo", "render", "putSecrets", "commit", "dispatch"]);
  expect(atSecrets).toEqual({ saved: true, lead: true, playbook: "App rules.", commits: 0 });
  // The workflow starts once the files are on the branch, before the goals are approved.
  expect(stateAtDispatch).toBe("draft/1");
  expect(state.expoSlugs).toEqual(["streaks"]);
  expect(state.renders).toEqual([
    {
      owner: "acme",
      name: "streaks",
      displayName: "Streaks",
      web: true,
      mobile: true,
      expo: { owner: "acme-expo", projectId: expoId },
    },
  ]);
  // Optional secrets are copied only when set; the Apple trio was not.
  expect(state.puts).toEqual([
    {
      owner: "acme",
      name: "streaks",
      secrets: {
        CLOUDFLARE_API_TOKEN: "cf-secret-value",
        EXPO_TOKEN: "expo-secret-value",
        RESEND_API_KEY: "resend-secret-value",
      },
    },
  ]);
  expect(f.commits).toHaveLength(1);
  const paths = f.commits[0]!.files.map((file) => file.path);
  expect(paths).toContain(".github/workflows/staging.yml");
  expect(paths).toContain("README.md");
  expect(paths).toContain("design/index.html");
  expect(paths).toContain("design/today.html");
  expect(new Set(paths).size).toBe(paths.length);
  // The stored design wins a duplicate path.
  const index = f.commits[0]!.files.find((file) => file.path === "design/index.html")!;
  expect(new TextDecoder().decode(index.bytes)).toBe("<p>Run</p>");
  expect(state.dispatched).toEqual([{ owner: "acme", name: "streaks", workflow: "setup-staging.yml", ref: "main" }]);
  expect(result.app).toEqual({
    displayName: "Streaks",
    bundleId: "app.acme.streaks",
    stagingBundleId: "app.acme.streaks.staging",
    expoProject: { owner: "acme-expo", projectId: expoId },
  });
  expect(f.designs.latest(goal.id)).toBeNull();
});

test("Expo refusing the project is a note for the owner, and the app is made without it", async () => {
  const f = open();
  const state = withApp(f);
  state.failExpo = new ExpoProjectError("Expo could not be reached.");
  const goal = f.product("new");

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(f.goals.get(goal.id)?.state).toBe("approved");
  expect(state.renders[0]?.expo).toBeUndefined();
  expect(result.app?.expoProject).toBeUndefined();
  expect(result.app?.expoWarning).toBe("Expo could not be reached.");
  expect(result.app?.warning).toBeUndefined();
});

test("any other failure while making the Expo project says nothing of it, and the app is still made", async () => {
  const f = open();
  const state = withApp(f);
  state.failExpo = new Error("token expo-secret-value leaked");
  const goal = f.product("new");

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(result.app?.expoWarning).toBe("Expo did not answer.");
  expect(JSON.stringify(result)).not.toContain("expo-secret-value");
});

test("a product with no phone app asks Expo for nothing", async () => {
  const f = open();
  withApp(f);
  const webOnly = { ...plan, repository: { ...plan.repository, mobile: false } };
  const goal = f.product("new", { written: webOnly });

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(webOnly));

  expect(f.calls).not.toContain("expo");
  expect(result.app?.expoWarning).toBeUndefined();
});

test("a new phone app also starts iOS signing when the App Store Connect key is already saved", async () => {
  const f = open();
  const state = withApp(f, {
    app_store_connect_key: "key-secret-value",
    app_store_connect_key_id: "keyid-secret-value",
    app_store_connect_issuer: "issuer-secret-value",
  });
  const goal = f.product("new");

  await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(state.dispatched.map((one) => one.workflow)).toEqual(["setup-staging.yml", "setup-signing.yml"]);
});

test("without the App Store Connect key, or without a phone app, approval starts no signing", async () => {
  const f = open();
  const state = withApp(f);
  const goal = f.product("new");
  await approveProduct(f.deps, goal.id, goalPlan.parse(plan));
  expect(state.dispatched.map((one) => one.workflow)).toEqual(["setup-staging.yml"]);

  const g = open();
  const webState = withApp(g, {
    app_store_connect_key: "key-secret-value",
    app_store_connect_key_id: "keyid-secret-value",
    app_store_connect_issuer: "issuer-secret-value",
  });
  const webOnly = { ...plan, repository: { ...plan.repository, mobile: false } };
  const webGoal = g.product("new", { written: webOnly });
  await approveProduct(g.deps, webGoal.id, goalPlan.parse(webOnly));
  expect(webState.dispatched.map((one) => one.workflow)).toEqual(["setup-staging.yml"]);
});

test("the Apple secrets are copied when they are set", async () => {
  const f = open();
  const state = withApp(f, {
    app_store_connect_key: "key-secret-value",
    app_store_connect_key_id: "keyid-secret-value",
    app_store_connect_issuer: "issuer-secret-value",
  });
  const goal = f.product("new");

  await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(Object.keys(state.puts[0]!.secrets).sort()).toEqual([
    "APP_STORE_CONNECT_ISSUER",
    "APP_STORE_CONNECT_KEY",
    "APP_STORE_CONNECT_KEY_ID",
    "CLOUDFLARE_API_TOKEN",
    "EXPO_TOKEN",
    "RESEND_API_KEY",
  ]);
});

test("a plan with no phone app reaches the template as web only", async () => {
  const f = open();
  const state = withApp(f);
  const webOnly = { ...plan, repository: { ...plan.repository, mobile: false } };
  const goal = f.product("new", { written: webOnly });

  await approveProduct(f.deps, goal.id, goalPlan.parse(webOnly));

  expect(state.renders[0]).toMatchObject({ web: true, mobile: false });
});

test("the plan's web flag reaches the template, and a name with dots and capitals gets a valid bundle ID", async () => {
  const f = open();
  const state = withApp(f);
  const named = { ...plan, repository: { ...plan.repository, name: "My.Streaks-App", web: true } };
  const goal = f.product("new", { written: named });

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(named));

  expect(state.renders[0]).toMatchObject({ name: "My.Streaks-App", web: true });
  expect(result.app).toMatchObject({
    bundleId: "app.acme.mystreaksapp",
    stagingBundleId: "app.acme.mystreaksapp.staging",
  });
});

test("the audit names the secrets and never a value", async () => {
  const f = open();
  withApp(f);
  const goal = f.product("new");

  await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  const entry = f.auditLog.find((one) => one.action === "app.secrets_copied");
  expect(entry?.summary).toContain("CLOUDFLARE_API_TOKEN");
  expect(entry?.summary).toContain("EXPO_TOKEN");
  expect(JSON.stringify(f.auditLog)).not.toMatch(/secret-value/);
});

test("a retry after the secrets failed creates no second repository and sends them all again", async () => {
  const f = open();
  const state = withApp(f);
  const goal = f.product("new");
  state.failPut = new ActionsSecretError(
    "GitHub did not allow this. Sign out, sign in with GitHub again, then try again.",
    ["repo"],
    ["CLOUDFLARE_API_TOKEN"],
  );

  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(plan))).rejects.toBeInstanceOf(ProductApprovalError);
  expect(f.goals.get(goal.id)?.state).toBe("draft");
  expect(f.commits).toHaveLength(0);
  expect(f.goals.get(goal.id)?.repositoryId).not.toBe(NEW_PROJECT_ID);

  state.failPut = null;
  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(f.calls.filter((call) => call === "create")).toHaveLength(1);
  expect(Object.keys(state.puts[0]!.secrets)).toHaveLength(3);
  expect(f.created).toHaveLength(1);
  expect(f.commits).toHaveLength(1);
  expect(result.app?.bundleId).toBe("app.acme.streaks");
  expect(f.goals.get(goal.id)?.state).toBe("approved");
});

test("the secrets failure says what to do, never a value", async () => {
  const f = open();
  const state = withApp(f);
  const goal = f.product("new");
  state.failPut = new ActionsSecretError("GitHub could not save the secret EXPO_TOKEN (500). Try again.", undefined, [
    "CLOUDFLARE_API_TOKEN",
  ]);

  const error = await approveProduct(f.deps, goal.id, goalPlan.parse(plan)).catch((caught) => caught);

  expect(error).toBeInstanceOf(ProductApprovalError);
  expect(error.message).toContain("GitHub could not save the secret EXPO_TOKEN (500). Try again.");
  expect(error.message).toContain("Approve again");
  expect(error.message).not.toMatch(/secret-value/);
});

test("a setup workflow that could not start is a warning, and the approval stands", async () => {
  const f = open();
  const state = withApp(f);
  state.failDispatch = new ActionsSecretError("GitHub could not start setup-staging.yml (404).");
  const goal = f.product("new");

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(f.goals.get(goal.id)?.state).toBe("approved");
  expect(result.app?.warning).toContain("GitHub could not start setup-staging.yml (404).");
  expect(f.designs.latest(goal.id)).toBeNull();
});

test("a setup workflow GitHub cannot see yet, right after the first commit, is tried again", async () => {
  const f = open();
  const state = withApp(f);
  const waits: number[] = [];
  f.deps.wait = async (ms) => {
    waits.push(ms);
  };
  const notYet = () => new WorkflowNotFoundError("GitHub could not start setup-staging.yml (404).");
  state.failDispatches = [notYet(), notYet()];
  const goal = f.product("new");

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(result.app?.warning).toBeUndefined();
  expect(state.dispatched).toHaveLength(1);
  expect(waits).toHaveLength(2);
});

test("a setup workflow still missing after the tries is a warning", async () => {
  const f = open();
  const state = withApp(f);
  let tries = 0;
  f.deps.wait = async () => {};
  const dispatch = f.deps.app!.dispatch;
  f.deps.app!.dispatch = async (input) => {
    tries++;
    state.failDispatches = [new WorkflowNotFoundError("GitHub could not start setup-staging.yml (404).")];
    return dispatch(input);
  };
  const goal = f.product("new");

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(tries).toBeGreaterThan(2);
  expect(result.app?.warning).toContain("(404)");
});

test("an existing repository's approval gets no template, no secrets and no checks", async () => {
  const f = open();
  const state = withApp(f, { cloudflare: undefined });
  const goal = f.product("existing");

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(existingPlan));

  expect(f.calls).toEqual(["commit"]);
  expect(state.scopeChecks).toBe(0);
  expect(state.puts).toEqual([]);
  expect(result.app).toBeUndefined();
});

test("the real scope check asks GitHub once with the account token and reads x-oauth-scopes", async () => {
  const seen: { url: string; authorization: string | null }[] = [];
  const reply = (headers: Record<string, string>): typeof fetch =>
    (async (url, init) => {
      seen.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
      return new Response("{}", { status: 200, headers });
    }) as typeof fetch;
  const tokens = { read: (name: TokenName) => (name === "github_account" ? "gho_account" : undefined) };

  expect(await githubApp(tokens, reply({ "x-oauth-scopes": "repo, workflow" })).scopes()).toEqual(["repo", "workflow"]);
  expect(await githubApp(tokens, reply({})).scopes()).toBeUndefined();
  expect(seen[0]).toEqual({ url: "https://api.github.com/user", authorization: "Bearer gho_account" });
});

test("a product name too long for the app is refused before anything is created, and before GitHub is asked", async () => {
  const f = open();
  const state = withApp(f);
  const goal = f.goals.create({
    repositoryId: NEW_PROJECT_ID,
    title: "A".repeat(150),
    description: "Long",
    provider: "claude",
    product: true,
    design: "new",
  });
  f.writePlan(goal.id, plan);
  const stored = f.goals.latestPlan(goal.id)!;
  for (const path of [...requiredDesignFiles, ...screens]) {
    f.designs.stage(goal.id, stored.jobId, stored.generation, path, page(path === "tokens.json" ? "{}" : "<p>x</p>"));
  }
  f.designs.seal(goal.id, stored.jobId, stored.generation, stored.id);

  const error = await approveProduct(f.deps, goal.id, goalPlan.parse(plan)).catch((caught) => caught);

  expect(error).toBeInstanceOf(ProductApprovalError);
  // There is no rename button: a reply in the design's thread is the way to change the name.
  expect(error.message).toMatch(/reply in the design's thread/i);
  expect(f.calls).toEqual([]);
  expect(state.scopeChecks).toBe(0);
});

test("the name the plan gives the product is the app's name, whatever the first line of the request was", async () => {
  const f = open();
  const state = withApp(f);
  const named = { ...plan, repository: { ...plan.repository, displayName: "Sidequest" } };
  const goal = f.goals.create({
    repositoryId: NEW_PROJECT_ID,
    title: `Sidequest, a UK phone app for finding something to do nearby. ${"More words. ".repeat(10)}`,
    description: "Long",
    provider: "claude",
    product: true,
    design: "new",
  });
  f.writePlan(goal.id, named);
  const stored = f.goals.latestPlan(goal.id)!;
  for (const path of [...requiredDesignFiles, ...screens]) {
    f.designs.stage(goal.id, stored.jobId, stored.generation, path, page(path === "tokens.json" ? "{}" : "<p>x</p>"));
  }
  f.designs.seal(goal.id, stored.jobId, stored.generation, stored.id);

  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(named));

  expect(state.renders[0]).toMatchObject({ displayName: "Sidequest" });
  expect(result.app).toMatchObject({ displayName: "Sidequest" });
  // The goal takes the name too, so Slack and the dashboard show it.
  expect(f.goals.get(goal.id)?.title).toBe("Sidequest");
});

test("the scope check says plainly when there is no sign-in, GitHub refuses it or cannot be reached", async () => {
  const token = { read: (name: TokenName) => (name === "github_account" ? "gho_account" : undefined) };
  const answer = (status: number): typeof fetch => (async () => new Response("{}", { status })) as typeof fetch;
  const down: typeof fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const cases: [string, ReturnType<typeof githubApp>, RegExp][] = [
    ["no token", githubApp({ read: () => undefined }, answer(200)), /sign in with GitHub again/i],
    ["401", githubApp(token, answer(401)), /sign in with GitHub again/i],
    ["500", githubApp(token, answer(500)), /could not be reached/i],
    ["403", githubApp(token, answer(403)), /could not be reached/i],
    ["network", githubApp(token, down), /could not be reached/i],
  ];

  for (const [, app, words] of cases) {
    const f = open();
    f.deps.app = { ...withAppShared(f), scopes: app.scopes };
    const goal = f.product("new");
    const error = await approveProduct(f.deps, goal.id, goalPlan.parse(plan)).catch((caught) => caught);
    expect(error).toBeInstanceOf(ProductApprovalError);
    expect(error.message).toMatch(words);
    expect(f.calls).toEqual([]);
  }
});

function withAppShared(f: ReturnType<typeof open>): ProductApp {
  withApp(f);
  return f.deps.app!;
}

test("the production wiring includes the app, so a forgotten spread cannot downgrade approval", () => {
  expect(githubProjects({ read: () => undefined }).app).toBeDefined();
});

test("a retry after the commit failed (secrets already put) creates one repository in all", async () => {
  const f = open();
  const state = withApp(f);
  const goal = f.product("new");
  f.fail.commit = new CommitError("GitHub could not save the files (500). Try again.");

  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(plan))).rejects.toBeInstanceOf(ProductApprovalError);
  expect(state.puts).toHaveLength(1);

  delete f.fail.commit;
  const result = await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  expect(f.created).toHaveLength(1);
  expect(f.calls.filter((call) => call === "create")).toHaveLength(1);
  expect(state.puts).toHaveLength(2);
  expect(result.app?.bundleId).toBe("app.acme.streaks");
  expect(f.goals.get(goal.id)?.state).toBe("approved");
});

test("a new product's repository is marked as an app before its files are committed, and again on a retry", async () => {
  const f = open();
  withApp(f);
  const goal = f.product("new");
  let markedAtCommit: string[] | undefined;
  const commit = f.deps.commit;
  f.deps.commit = async (input) => {
    markedAtCommit ??= [...f.marked];
    return commit(input);
  };
  f.fail.commit = new CommitError("GitHub could not save the files (500). Try again.");

  await expect(approveProduct(f.deps, goal.id, goalPlan.parse(plan))).rejects.toBeInstanceOf(ProductApprovalError);
  delete f.fail.commit;
  await approveProduct(f.deps, goal.id, goalPlan.parse(plan));

  const repository = f.repositories.list().find((one) => one.name === "streaks")!;
  expect(f.marked).toEqual([repository.id, repository.id]);
  expect(markedAtCommit).toEqual([repository.id]);
});

test("a repository the factory already had, and a product without the app wiring, are not marked", async () => {
  const f = open();
  withApp(f);
  await approveProduct(f.deps, f.product("existing").id, goalPlan.parse(existingPlan));

  const bare = open();
  await approveProduct(bare.deps, bare.product("new").id, goalPlan.parse(plan));

  expect([f.marked, bare.marked]).toEqual([[], []]);
});

function copyFixture(values: Partial<Record<TokenName, string>>) {
  const puts: { owner: string; name: string; secrets: Record<string, string> }[] = [];
  const state = { failFor: new Set<string>(), unexpected: new Set<string>() };
  const dispatched: string[] = [];
  const noWorkflow = new Set<string>();
  const app = {
    shared: { missing: () => [] as TokenName[], read: (name: TokenName) => values[name] },
    putSecrets: async (input: { owner: string; name: string; secrets: Record<string, string> }) => {
      if (state.failFor.has(input.name)) throw new ActionsSecretError("GitHub did not allow this. Sign in again.");
      if (state.unexpected.has(input.name)) throw new Error(`boom ${Object.values(input.secrets).join(",")}`);
      puts.push(input);
    },
    dispatch: async (input: { owner: string; name: string; workflow: string; ref: string }) => {
      if (noWorkflow.has(input.name)) throw new WorkflowNotFoundError("GitHub could not start it (404).");
      dispatched.push(`${input.owner}/${input.name}:${input.workflow}@${input.ref}`);
    },
  };
  const repositories = [
    {
      id: "1",
      owner: "acme",
      name: "streaks",
      defaultBranch: "main",
      releasedSha: null,
      lastOkSha: null,
      lastOkAt: null,
      lastFailedAt: null,
    },
    {
      id: "2",
      owner: "acme",
      name: "habits",
      defaultBranch: "main",
      releasedSha: null,
      lastOkSha: null,
      lastOkAt: null,
      lastFailedAt: null,
    },
    {
      id: "3",
      owner: "acme",
      name: "notes",
      defaultBranch: "main",
      releasedSha: null,
      lastOkSha: null,
      lastOkAt: null,
      lastFailedAt: null,
    },
  ];

  return {
    puts,
    state,
    dispatched,
    noWorkflow,
    repositories,
    run: (saved?: TokenName) =>
      copySharedSecretsToApps({ app, apps: { appRepositories: () => repositories }, ...(saved ? { saved } : {}) }),
  };
}

const appleKey = {
  app_store_connect_key: "key-value-1",
  app_store_connect_key_id: "kid-value-2",
  app_store_connect_issuer: "iss-value-3",
};

test("saving the App Store Connect key, once all three parts are set, starts iOS signing in each phone app", async () => {
  const c = copyFixture({ cloudflare: "cf-value-1", ...appleKey });
  (c.repositories[1] as { phone?: boolean }).phone = false;
  c.noWorkflow.add("notes");

  const result = await c.run("app_store_connect_issuer");

  expect(c.dispatched).toEqual(["acme/streaks:setup-signing.yml@main"]);
  // An app made before the workflow existed cannot start it; that is said, not thrown.
  expect(result.signing).toEqual({
    started: ["acme/streaks"],
    failed: [{ repository: "acme/notes", reason: "GitHub could not start it (404)." }],
  });
});

test("signing is not started for other secrets, or before the key has all three parts", async () => {
  const other = copyFixture({ cloudflare: "cf-value-1", ...appleKey });
  expect((await other.run("cloudflare")).signing).toBeUndefined();
  expect(other.dispatched).toEqual([]);

  const partial = copyFixture({ app_store_connect_key: "key-value-1", app_store_connect_key_id: "kid-value-2" });
  expect((await partial.run("app_store_connect_key_id")).signing).toBeUndefined();
  expect(partial.dispatched).toEqual([]);
});

test("a repository whose secrets could not be copied is not asked to set up signing", async () => {
  const c = copyFixture({ ...appleKey });
  c.state.failFor.add("habits");
  await c.run("app_store_connect_key");
  expect(c.dispatched).toEqual(["acme/streaks:setup-signing.yml@main", "acme/notes:setup-signing.yml@main"]);
});

test("saving a shared secret copies every set one to every app repository", async () => {
  const c = copyFixture({ cloudflare: "cf-value-1", expo: "expo-value-2", app_store_connect_key_id: "kid-3" });

  expect(await c.run()).toEqual({ copied: ["acme/streaks", "acme/habits", "acme/notes"], failed: [] });
  expect(c.puts).toHaveLength(3);
  expect(c.puts[0]?.secrets).toEqual({
    CLOUDFLARE_API_TOKEN: "cf-value-1",
    EXPO_TOKEN: "expo-value-2",
    APP_STORE_CONNECT_KEY_ID: "kid-3",
  });
});

test("a failure on one repository is reported by name and reason, never a value, and the others still get them", async () => {
  const c = copyFixture({ cloudflare: "cf-value-1", expo: "expo-value-2" });
  c.state.failFor.add("habits");
  c.state.unexpected.add("notes");

  const result = await c.run();

  expect(result.copied).toEqual(["acme/streaks"]);
  expect(result.failed.map((one) => one.repository)).toEqual(["acme/habits", "acme/notes"]);
  expect(JSON.stringify(result)).not.toContain("-value-");
  expect(result.failed[0]?.reason).toContain("Sign in again");
});

test("with no shared secret set, or no app repository, nothing is sent", async () => {
  const none = copyFixture({});
  expect(await none.run()).toEqual({ copied: [], failed: [] });
  expect(none.puts).toEqual([]);
});
