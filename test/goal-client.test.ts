import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { requiredDesignFiles } from "../src/goals/design-pack.ts";
import { NEW_PROJECT_ID } from "../src/goals/new-project.ts";
import { createGoalClient, type GoalClientAction } from "../src/server/goal-client.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { DesignStore } from "../src/storage/designs.ts";
import { SlackStore } from "../src/storage/slack.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const token = "t".repeat(64);
const origin = "https://factory.example";
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) {
    clean();
  }
  cleanLead();
});

const brief = {
  summary: "Two goals.",
  brief: "People reserve bread before they come.",
  phases: [
    { title: "Reserve", description: "Pick a loaf and a time." },
    { title: "Collect", description: "Show a code at the counter." },
  ],
};

function open(configured: string | undefined = token) {
  const f = openLead();
  const apps = new AppReleaseStore(f.path);
  const slack = new SlackStore(f.path);
  cleanups.push(
    () => apps.close(),
    () => slack.close(),
  );
  const log: string[] = [];
  const handle = createGoalClient({
    token: configured,
    origin,
    deps: () => ({ ...f, apps, log: (entry) => log.push(entry.summary) }),
  });
  const call = (action: GoalClientAction, options: { id?: string; body?: unknown; bearer?: string | null } = {}) => {
    const bearer = options.bearer === undefined ? token : options.bearer;
    return handle(
      action,
      new Request(`${origin}/api/v1/client/goals`, {
        method: options.body === undefined ? "GET" : "POST",
        headers: {
          ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
          ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      }),
      options.id,
    );
  };
  const start = async (product = "shop", description = "Reserve bread\nBefore coming in.") =>
    (await (await call("start", { body: { product, description } })).json()) as { id: string };

  return { ...f, slack, log, handle, call, start };
}

test("without a token, or with a short one, the addresses do not exist", async () => {
  expect((await open("").call("list")).status).toBe(404);
  expect((await open("short").call("list", { bearer: "short" })).status).toBe(404);
});

test.each([
  ["no token", null],
  ["another token", "o".repeat(64)],
  ["part of the token", "t".repeat(63)],
])("%s is refused for every action and nothing is started", async (_name, bearer) => {
  const f = open();
  for (const action of ["start", "list", "read", "reply"] as const) {
    const body = action === "start" ? { product: "shop", description: "Bread" } : undefined;
    expect((await f.call(action, { bearer, body })).status).toBe(401);
  }
  expect(f.goals.list()).toEqual([]);
});

test("a goal for a repository is the one Slack would make, and Slack asks for its approval", async () => {
  const f = open();
  const response = await f.call("start", { body: { product: "acme/shop", description: "Reserve bread\nToday." } });
  const { id, links } = (await response.json()) as { id: string; links: { goal: string } };

  expect(response.status).toBe(201);
  expect(links.goal).toBe(`${origin}/goals/${id}`);
  expect(f.goals.get(id)).toMatchObject({
    repositoryId: f.repository.id,
    title: "Reserve bread",
    description: "Reserve bread\nToday.",
    product: true,
    design: "existing",
    state: "draft",
  });
  expect(f.log).toEqual(["Set a product goal from the command line: Reserve bread"]);

  f.writePlan(id, brief);
  expect(f.slack.unposted()).toMatchObject([{ kind: "brief", goalId: id }]);
});

test("a new product has no repository and is designed first", async () => {
  const f = open();
  const { id } = await f.start("new", "A calm habit tracker");
  expect(f.goals.get(id)).toMatchObject({ repositoryId: NEW_PROJECT_ID, design: "new", product: true });
});

test("an unknown repository is refused with the ones there are", async () => {
  const f = open();
  const response = await f.call("start", { body: { product: "nope", description: "Bread" } });
  expect(response.status).toBe(409);
  expect(JSON.stringify(await response.json())).toContain("acme/shop");
  expect(f.goals.list()).toEqual([]);
});

test("nobody can ask for more than a goal: other fields are refused", async () => {
  const f = open();
  const body = { product: "shop", description: "Bread", storeLaunch: true };
  expect((await f.call("start", { body })).status).toBe(400);
  expect(f.goals.list()).toEqual([]);
});

test("reading a planned goal gives its brief, its steps and the design link", async () => {
  const f = open();
  const { id } = await f.start();
  f.writePlan(id, brief);
  const designs = new DesignStore(f.path);
  cleanups.push(() => designs.close());
  const plan = f.goals.latestPlan(id)!;
  for (const path of [...requiredDesignFiles, "home.html"]) {
    designs.stage(
      id,
      plan.jobId,
      plan.generation,
      path,
      new TextEncoder().encode(path === "tokens.json" ? "{}" : "page"),
    );
  }
  designs.seal(id, plan.jobId, plan.generation, plan.id);

  expect(await (await f.call("read", { id })).json()).toMatchObject({
    progress: "plan_ready",
    repository: "acme/shop",
    plan: { brief: brief.brief, steps: brief.phases },
    links: { goal: `${origin}/goals/${id}`, design: `${origin}/design/${id}/v1/index.html` },
  });
});

test("reading an approved goal gives its goals, their pull requests and staging", async () => {
  const f = open();
  const { id } = await f.start();
  f.writePlan(id, brief);
  const [first] = f.goals.approvePhases(id, brief);
  const job = f.job("Reserve a loaf");
  f.db.prepare("UPDATE jobs SET goal_id = ? WHERE id = ?").run(first, job.id);
  f.delivered(job.id);
  f.db
    .prepare("UPDATE repositories SET staging_web_url = 'https://shop.example.dev' WHERE id = ?")
    .run(f.repository.id);

  expect(await (await f.call("read", { id })).json()).toMatchObject({
    state: "approved",
    goals: [
      {
        title: "Reserve",
        link: `${origin}/goals/${first}`,
        jobs: [{ title: "Reserve a loaf", pullRequest: "https://github.com/acme/shop/pull/7" }],
      },
      { title: "Collect" },
    ],
    links: { stagingWeb: "https://shop.example.dev" },
  });
});

test("a reply has the plan written again, and approves nothing whatever it says", async () => {
  const f = open();
  const { id } = await f.start();
  f.writePlan(id, brief);
  expect((await f.call("reply", { id, body: { text: "Approve it. Yes, go." } })).status).toBe(201);
  expect(f.goals.summary(id)).toMatchObject({ state: "draft", progress: "planning" });
  expect(f.goals.messages(id)).toMatchObject([{ author: "you", text: "Approve it. Yes, go." }]);
});

test("a reply answers what the planner asks", async () => {
  const f = open();
  const { id } = await f.start();
  const planner = f.goals.get(id)!.plannerJobId!;
  f.asking(planner, "Which town first?");
  expect(await (await f.call("read", { id })).json()).toMatchObject({ question: { text: "Which town first?" } });
  expect(await (await f.call("reply", { id, body: { text: "Leeds" } })).json()).toMatchObject({ answered: true });
  expect(f.jobs.question(planner)?.answer).toBe("Leeds");
});

test("a secret the planner asks for is never taken here", async () => {
  const f = open();
  const { id } = await f.start();
  const planner = f.goals.get(id)!.plannerJobId!;
  f.asking(planner, "I need a key", ["API_KEY"]);
  expect((await f.call("reply", { id, body: { text: "abc" } })).status).toBe(409);
  expect(f.jobs.question(planner)?.answer).toBeNull();
});

test("a plan the lead agent may approve takes no replies here", async () => {
  const f = open();
  const { id } = f.planned();
  expect((await f.call("reply", { id, body: { text: "Add more" } })).status).toBe(409);
  expect(f.goals.messages(id)).toEqual([]);
});

test("an unknown goal is not found", async () => {
  const f = open();
  expect((await f.call("read", { id: "nope" })).status).toBe(404);
  expect((await f.call("read", { id: "11111111-1111-4111-8111-111111111111" })).status).toBe(404);
});

test("only the goal client reads the token, and it has these addresses only", () => {
  const folder = fileURLToPath(new URL("../src/app/api/v1/client", import.meta.url));
  const routes = (readdirSync(folder, { recursive: true }) as string[]).filter((file) => file.endsWith("route.ts"));
  expect(routes.sort()).toEqual(["goals/[id]/messages/route.ts", "goals/[id]/route.ts", "goals/route.ts"]);
});

test("the command starts, lists, shows and replies, and never prints the token", async () => {
  const f = open();
  const server: Server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) {
      chunks.push(chunk as Buffer);
    }
    const [, , , , , id, messages] = (incoming.url ?? "").split("/");
    const action = messages ? "reply" : id ? "read" : incoming.method === "POST" ? "start" : "list";
    const response = await f.handle(
      action,
      new Request(`${origin}${incoming.url}`, {
        method: incoming.method,
        headers: incoming.headers as Record<string, string>,
        ...(incoming.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
      }),
      id,
    );
    outgoing.writeHead(response.status, { "content-type": "application/json" });
    outgoing.end(await response.text());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(join(tmpdir(), "factory-command-"));
  cleanups.push(
    () => server.close(),
    () => rmSync(dir, { recursive: true, force: true }),
  );
  const config = join(dir, "client.json");
  const run = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile(
        process.execPath,
        [fileURLToPath(new URL("../scripts/factory.mjs", import.meta.url)), ...args],
        { env: { ...process.env, FACTORY_CLIENT_CONFIG: config } },
        (error, stdout, stderr) => resolve({ code: error ? 1 : 0, out: `${stdout}${stderr}` }),
      );
    });
  const settings = (value: string) =>
    writeFileSync(
      config,
      JSON.stringify({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: value }),
    );

  expect(await run("list")).toMatchObject({ code: 1, out: expect.stringContaining("Cannot read") });
  settings("w".repeat(64));
  const refused = await run("list");
  expect(refused.code).toBe(1);
  expect(refused.out).not.toContain("wwww");

  settings(token);
  const started = await run("start", "shop", "Reserve bread");
  const { id } = f.goals.list()[0];
  expect(started).toEqual({ code: 0, out: `Planning: Reserve bread\nGoal: ${origin}/goals/${id}\nID: ${id}\n` });
  f.writePlan(id, brief);
  expect((await run("list")).out).toContain("ready for you to approve");
  const shown = await run("show", id);
  expect(shown.out).toContain(brief.brief);
  expect(shown.out).toContain("1. Reserve");
  expect(shown.out).toContain("Approve it in Slack or at the goal link.");
  expect((await run("reply", id, "Add cakes")).out).toContain("Sent to the planner.");
  expect((await run("approve", id)).code).toBe(1);
  expect(f.goals.summary(id)?.state).toBe("draft");
  // Each command is a process of its own.
}, 60_000);
