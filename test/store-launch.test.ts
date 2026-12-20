import { afterEach, expect, test } from "vitest";
import { goalPlan, plannerPrompt } from "../src/goals/plan.ts";
import { storeLaunchProblem, storeLaunchRules } from "../src/goals/store-launch.ts";
import { handleSlack, type SlackDeps } from "../src/slack/handle.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { SlackStore } from "../src/storage/slack.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const owner = "U0OWNER";
const stores: { close(): void }[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  cleanLead();
});

function open(options: { app?: boolean; phone?: boolean } = {}) {
  const f = openLead();
  const slack = new SlackStore(f.path, { now: () => f.clock.now });
  const apps = new AppReleaseStore(f.path);
  stores.push(slack, apps);
  slack.setOwner(owner);
  if (options.app !== false) apps.markApp(f.repository.id, { phone: options.phone !== false });
  const said: string[] = [];
  const deps: SlackDeps = {
    slack,
    lead: f.lead,
    jobs: f.jobs,
    goals: f.goals,
    repositories: f.repositories,
    settings: f.settings,
    approveProduct: async () => {
      throw new Error("not used");
    },
    log: () => {},
    now: () => f.clock.now,
    say: async (_channel, text) => void said.push(text),
  };
  let count = 0;
  const message = (text: string) =>
    handleSlack(deps, {
      type: "events_api",
      payload: {
        event_id: `Ev${++count}`,
        event: { type: "message", channel_type: "im", channel: "D1", user: owner, text, ts: `9.${count}` },
      },
    });

  return { ...f, said, message };
}

test("launch <app> plans the first launch of an app from the template", async () => {
  const f = open();
  await f.message("launch shop");
  expect(f.goals.list()).toMatchObject([
    { repositoryId: f.repository.id, title: "First App Store launch", storeLaunch: true },
  ]);
  expect(f.goals.list()[0].product).toBeUndefined();
  expect(f.said).toEqual(["Planning the App Store launch of acme/shop. I'll send you the plan to approve."]);
  await f.message("launch acme/shop");
  expect(f.goals.list()).toHaveLength(1);
});

test("an unknown name lists the repositories", async () => {
  const f = open();
  await f.message("launch nothing");
  expect(f.said[0]).toContain("don't know a repository called that");
  expect(f.said[0]).toContain("• acme/shop");
  expect(f.goals.list()).toEqual([]);
});

test("a repository that is not from the app template is refused", async () => {
  const f = open({ app: false });
  await f.message("launch shop");
  expect(f.said).toEqual(["Only apps made from the app template can go to the App Store."]);
  expect(f.goals.list()).toEqual([]);
});

test("a web-only app has no store to launch to", async () => {
  const f = open({ phone: false });
  await f.message("launch shop");
  expect(f.said).toEqual(["acme/shop has no phone app, so there is nothing to launch in the App Store."]);
  expect(f.goals.list()).toEqual([]);
});

test("a second launch while one is open is refused, and allowed once it is cancelled", async () => {
  const f = open();
  await f.message("launch shop");
  await f.message("launch shop");
  expect(f.said[1]).toContain("not finished");
  expect(f.goals.list()).toHaveLength(1);
  f.goals.cancel(f.goals.list()[0].id);
  await f.message("launch shop");
  expect(f.goals.list()).toHaveLength(2);
});

test("help names launch", async () => {
  const f = open();
  await f.message("help");
  expect(f.said[0]).toContain("launch <app>");
});

const job = (launchPart?: string, dependsOn: number[] = []) => ({
  title: launchPart ?? "extra",
  launchPart,
  dependsOn,
});
const plan = (jobs: ReturnType<typeof job>[]) => goalPlan.parse({ summary: "s", jobs });
const full = () => [
  job("pages"),
  job("listing"),
  job("screenshots", [1]),
  job("reviewer"),
  job("audit-1", [0, 1, 2]),
  job("audit-2", [4]),
];

test("storeLaunchProblem asks for the fixed jobs", () => {
  expect(storeLaunchProblem(plan(full()))).toBeNull();
  const noReviewer = [job("pages"), job("listing"), job("screenshots", [1]), job("audit-1", [0]), job("audit-2", [3])];
  expect(storeLaunchProblem(plan(noReviewer))).toBeNull();
  expect(storeLaunchProblem(plan(full().slice(0, 5)))).toContain('"audit-2"');
  expect(storeLaunchProblem(plan([...full(), job("pages")]))).toContain('"pages"');
  expect(storeLaunchProblem(plan([...full(), job("reviewer")]))).toContain("reviewer");
  const independent = full();
  independent[5] = job("audit-2");
  expect(storeLaunchProblem(plan(independent))).toContain("must depend");
  expect(storeLaunchProblem(plan([job()]))).toContain('"pages"');
});

test("a plan of another goal carries no launch part", () => {
  expect(storeLaunchProblem(plan(full()), false)).toContain("launchPart");
  expect(storeLaunchProblem(plan([job()]), false)).toBeNull();
  expect(goalPlan.safeParse({ summary: "s", jobs: [{ title: "a", launchPart: "other" }] }).success).toBe(false);
});

test("approving a launch plan without its jobs is refused", () => {
  const f = open();
  const goal = f.goals.create({
    repositoryId: f.repository.id,
    title: "First App Store launch",
    provider: "claude",
    storeLaunch: true,
  });
  f.attempt(goal.plannerJobId!, "ready");
  f.db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(goal.plannerJobId);
  expect(() => f.goals.approve(goal.id, plan(full().slice(0, 5)))).toThrow("audit-2");
  expect(f.goals.approve(goal.id, plan(full()))).toHaveLength(6);
});

test("the planner prompt of a launch goal holds the launch rules", () => {
  const goal = { title: "t", description: "d" };
  const prompt = plannerPrompt(goal, "", [], false, false, "", false, null, true);
  expect(prompt).toContain(storeLaunchRules);
  expect(prompt).toContain("1290x2796");
  expect(prompt).toContain("430x932");
  expect(plannerPrompt(goal)).not.toContain(storeLaunchRules);
});

test("a launch goal's plan cannot be swapped for phases", () => {
  const f = open();
  const goal = f.goals.create({
    repositoryId: f.repository.id,
    title: "First App Store launch",
    provider: "claude",
    storeLaunch: true,
  });
  f.attempt(goal.plannerJobId!, "ready");
  f.db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(goal.plannerJobId);
  const phases = {
    summary: "s",
    phases: [
      { title: "a", description: "d" },
      { title: "b", description: "d" },
    ],
  };
  expect(() => f.goals.approvePhases(goal.id, phases)).toThrow("A launch plan lists its jobs, not phases.");
});
