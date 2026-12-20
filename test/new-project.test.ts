import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { AgentRun, RunnerConfiguration } from "../src/agents/runner.ts";
import { NEW_PROJECT_ID, newProjectProblem, projectRepository } from "../src/goals/new-project.ts";
import { createGitHubRepository, RepositoryNameTakenError } from "../src/scm/github-create.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { DecisionStore } from "../src/storage/decisions.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob } from "../src/workers/execution.ts";
import { scratchRepository } from "../src/workers/local-repositories.ts";
import { createLocalWorkspace, runGit } from "../src/workspaces/local.ts";

const repository_ = { name: "side-quest", description: "Track side quests", private: true, web: false, mobile: true };
const plan_ = {
  summary: "Set up the app, then add quests and sign-in.",
  repository: repository_,
  jobs: [{ title: "Set up the project" }, { title: "Add quests" }, { title: "Add sign-in", dependsOn: [1] }],
};

async function setup(options: { create?: (input: typeof repository_) => Promise<unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-project-"));
  const path = join(dir, "factory.sqlite");
  const stores = {
    jobs: new JobStore(path),
    claims: new ClaimStore(path),
    workers: new WorkerCredentialStore(path),
    repositories: new RepositoryStore(path),
    settings: new SettingsStore(path),
    goals: new GoalStore(path),
    audit: new AuditStore(path),
    decisions: new DecisionStore(path),
  };
  const created: unknown[] = [];
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    ...stores,
    isIdempotencyConflict: () => false,
    projects: {
      create: async (input: typeof repository_) => {
        await options.create?.(input);
        created.push(input);
        return { owner: "acme", name: input.name, defaultBranch: "main" };
      },
      // A new project's plan has jobs, not a design: nothing is committed for it.
      commit: async () => {
        throw new Error("Nothing is committed for a new project");
      },
    },
  });
  const workerApi = createWorkerApi({ claims: stores.claims });
  const post = (url: string, body?: unknown) =>
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const response = await admin(
    "createGoal",
    post("https://f.example/api/v1/goals", {
      newProject: true,
      title: "Side quest tracker",
      description: "An app for side quests.",
      provider: "claude",
    }),
  );
  expect(response.status).toBe(201);
  const { goal } = (await response.json()) as { goal: { id: string; repositoryId: string; plannerJobId: string } };
  const { credential } = stores.workers.redeemEnrollment(
    stores.workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
  );
  const prompts: string[] = [];
  let runs = 0;

  async function run(write: (env: NodeJS.ProcessEnv) => void) {
    runs += 1;
    return executeOneJob({
      apiUrl: "https://factory.example",
      credential,
      repositories: new Map(),
      resolveRepository: async (_target, id) =>
        id === NEW_PROJECT_ID
          ? { repositoryPath: "/scratch", workspaceRoot: dir, baseCommit: "a".repeat(40) }
          : undefined,
      runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 60_000, maxOutputBytes: 10_000 },
      supportedProviders: ["claude"],
      platform: "linux",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const action = String(input).split("/").pop() as Parameters<typeof workerApi>[0];
        return workerApi(action, new Request(String(input), init));
      }) as typeof fetch,
      start: async (config: RunnerConfiguration, prompt: string): Promise<AgentRun> => {
        prompts.push(prompt);
        write(config.env);
        return {
          completion: Promise.resolve({ sessionId: "11111111-1111-4111-8111-111111111111", stdout: "", stderr: "" }),
          stop: async () => {},
        };
      },
      createWorkspace: async () => ({ path: join(dir, `run-${runs}`), branch: "chore/x", commit: "a".repeat(40) }),
      verify: async () => {
        throw new Error("A planner is never verified");
      },
      listCommits: async () => [],
      inspectRepositoryConfig: async () => [],
      safetyMarginMs: 100,
    });
  }

  const read = async () =>
    (await (
      await admin("getGoal", new Request(`https://f.example/api/v1/goals/${goal.id}`), { id: goal.id })
    ).json()) as {
      goal: { progress: string; state: string; newProject?: boolean; discussing?: boolean; repositoryId: string };
      plan: { plan: typeof plan_ } | null;
      messages: { author: string; text: string }[];
      jobs: { id: string; title: string; dependsOn: string[] }[];
    };
  const action = (name: "writeGoalPlan" | "approveGoal", body?: unknown) =>
    admin(name, post(`https://f.example/api/v1/goals/${goal.id}`, body), { id: goal.id });
  const discuss = (text: string, meanwhile?: () => void) =>
    run((env) => {
      writeFileSync(env.FACTORY_REPLY_FILE!, text);
      meanwhile?.();
    });
  const writePlan = (plan: unknown = plan_) =>
    run((env) => {
      writeFileSync(env.FACTORY_PLAN_FILE!, JSON.stringify(plan));
      writeFileSync(
        env.FACTORY_DECISIONS_FILE!,
        JSON.stringify([
          { title: "Use TypeScript", context: "A web app", decision: "TypeScript", consequences: "Typed" },
        ]),
      );
    });

  return { ...stores, admin, goal, created, prompts, read, action, discuss, writePlan, post };
}

test("a new project is talked through before any plan is written", async () => {
  const app = await setup();

  expect((await app.discuss("Who is it for? I suggest just you at first.")).status).toBe("ready");
  expect(app.prompts[0]).toContain("new project");
  expect(app.prompts[0]).toContain("Do not write a plan");

  const detail = await app.read();
  expect(detail.goal).toMatchObject({ newProject: true, discussing: true, progress: "discussing" });
  expect(detail.plan).toBeNull();
  expect(detail.messages.at(-1)).toMatchObject({
    author: "planner",
    text: "Who is it for? I suggest just you at first.",
  });

  // A reply keeps the conversation going, still without a plan.
  app.goals.say(app.goal.id, "Just me.");
  await app.discuss("Then no accounts. Web or phone?");
  expect(app.prompts[1]).toContain("Just me.");
  expect((await app.read()).goal.progress).toBe("discussing");
});

test("asking for the plan gets one with the repository first, and creates nothing yet", async () => {
  const app = await setup();
  await app.discuss("What should it do?");

  expect((await app.action("writeGoalPlan")).status).toBe(200);
  await app.writePlan();

  const detail = await app.read();
  expect(detail.goal).toMatchObject({ progress: "plan_ready", newProject: true });
  expect(detail.goal.discussing).toBeUndefined();
  expect(detail.plan?.plan.repository).toEqual(repository_);
  expect(app.created).toEqual([]);
  expect(app.repositories.list()).toEqual([]);
});

test("approving creates the repository, adds it and creates jobs that wait for the setup job", async () => {
  const app = await setup();
  await app.discuss("What should it do?");
  await app.action("writeGoalPlan");
  await app.writePlan();

  const response = await app.action("approveGoal", {
    plan: { ...plan_, repository: { ...repository_, private: false } },
  });

  expect(response.status).toBe(200);
  expect(app.created).toEqual([{ ...repository_, private: false }]);
  const [repository] = app.repositories.list();
  expect(repository).toMatchObject({ owner: "acme", name: "side-quest", defaultBranch: "main" });
  const detail = await app.read();
  expect(detail.goal).toMatchObject({ state: "approved", repositoryId: repository.id });
  const [first, second, third] = detail.jobs;
  expect(first.dependsOn).toEqual([]);
  expect(second.dependsOn).toEqual([first.id]);
  expect(third.dependsOn).toEqual([second.id]);
  // What the planner decided is on the new repository's Reference page.
  expect(app.decisions.list({ repositoryId: repository.id }).map((entry) => entry.title)).toEqual(["Use TypeScript"]);
});

test("a name that is taken leaves the plan to be fixed and approved again", async () => {
  let taken = true;
  const app = await setup({
    create: async () => {
      if (taken) throw new RepositoryNameTakenError();
    },
  });
  await app.discuss("What should it do?");
  await app.action("writeGoalPlan");
  await app.writePlan();

  const refused = await app.action("approveGoal", { plan: plan_ });
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { error: { message: string } }).error.message).toContain("name");
  expect((await app.read()).goal.state).toBe("draft");

  taken = false;
  expect(
    (await app.action("approveGoal", { plan: { ...plan_, repository: { ...repository_, name: "side-quest-2" } } }))
      .status,
  ).toBe(200);
});

test("a plan without a repository, or one not yet written, creates nothing", async () => {
  const app = await setup();
  expect((await app.action("approveGoal", { plan: plan_ })).status).toBe(409);
  await app.discuss("What should it do?");
  expect((await app.action("approveGoal", { plan: plan_ })).status).toBe(409);
  await app.action("writeGoalPlan");
  await app.writePlan();
  const { repository: _, ...without } = plan_;
  expect((await app.action("approveGoal", { plan: without })).status).toBe(400);
  expect(app.created).toEqual([]);
});

test("GitHub is asked for a private repository with a first commit", async () => {
  const calls: { url: string; body: unknown; token: string | null }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      body: JSON.parse(String(init?.body)),
      token: new Headers(init?.headers).get("authorization"),
    });
    return Response.json({ name: "side-quest", default_branch: "main", owner: { login: "acme" } }, { status: 201 });
  }) as typeof fetch;

  expect(await createGitHubRepository(repository_, "token-123", fetcher)).toEqual({
    owner: "acme",
    name: "side-quest",
    defaultBranch: "main",
  });
  expect(calls).toEqual([
    {
      url: "https://api.github.com/user/repos",
      token: "Bearer token-123",
      body: { name: "side-quest", description: "Track side quests", private: true, auto_init: true },
    },
  ]);
  const taken = (async () =>
    Response.json({ errors: [{ message: "name already exists on this account" }] }, { status: 422 })) as typeof fetch;
  await expect(createGitHubRepository(repository_, "t", taken)).rejects.toBeInstanceOf(RepositoryNameTakenError);
});

test("the planner of a new project works in an empty repository of its own", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-scratch-"));
  const first = await scratchRepository(root, { PATH: process.env.PATH! });
  const again = await scratchRepository(root, { PATH: process.env.PATH! });

  expect(again.baseCommit).toBe(first.baseCommit);
  expect(await runGit(first.repositoryPath, ["ls-files"])).toBe("");
  const workspace = await createLocalWorkspace(first, {
    jobId: "job-1",
    branch: "chore/plan",
    commit: first.baseCommit,
  });
  expect(await runGit(workspace.path, ["rev-parse", "HEAD"])).toBe(first.baseCommit);
});

test("a message sent while the planner is replying gets its own reply", async () => {
  const app = await setup();

  await app.discuss("First reply", () => app.goals.say(app.goal.id, "Also make it work offline"));

  expect((await app.read()).goal.progress).toBe("planning");
  await app.discuss("Offline it is.");
  expect(app.prompts[1]).toContain("work offline");
  expect((await app.read()).goal.progress).toBe("discussing");
});

test("a new app has its web app, the front page with the download links, unless the plan leaves it out", () => {
  expect(projectRepository.parse({ name: "side-quest" }).web).toBe(true);
  expect(projectRepository.parse({ name: "side-quest", web: false }).web).toBe(false);
});

test("a repository has a phone app unless the plan says it is web only, and web only needs a web app", () => {
  expect(projectRepository.parse({ name: "side-quest" }).mobile).toBe(true);
  expect(projectRepository.parse({ name: "side-quest", mobile: false }).mobile).toBe(false);
  expect(projectRepository.safeParse({ name: "side-quest", mobile: "no" }).success).toBe(false);

  const jobs = [{ dependsOn: [] }];
  expect(
    newProjectProblem({ repository: projectRepository.parse({ name: "side-quest", mobile: false }), jobs }),
  ).toBeNull();
  expect(
    newProjectProblem({ repository: projectRepository.parse({ name: "side-quest", mobile: false, web: false }), jobs }),
  ).toBe("repository: a product with no phone app needs its web app");
});
