import { randomUUID } from "node:crypto";
import { afterEach, expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) {
    clean();
  }
  cleanLead();
});

type Action = Parameters<ReturnType<typeof createAdminApi>>[0];

function setup(auth: { signedIn?: boolean; trusted?: boolean } = {}, options: { on?: boolean } = {}) {
  const f = openLead(options);
  const audit = new AuditStore(f.path);
  const workers = new WorkerCredentialStore(f.path);
  cleanups.push(() => {
    audit.close();
    workers.close();
  });
  const admin = createAdminApi({
    auth: {
      authenticate: () => (auth.signedIn === false ? null : {}),
      hasTrustedOrigin: () => auth.trusted !== false,
    },
    jobs: f.jobs,
    repositories: f.repositories,
    workers,
    settings: f.settings,
    goals: f.goals,
    lead: f.lead,
    audit,
    isIdempotencyConflict: () => false,
  });
  const call = async (action: Action, method: string, body?: object, params = {}) => {
    const response = await admin(
      action,
      new Request("https://f.example/api/v1/lead", {
        method,
        ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      }),
      params,
    );
    const text = await response.text();

    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const read = async (action: Action, query: string) => {
    const response = await admin(action, new Request(`https://f.example/api/v1/lead?${query}`), {});

    return { status: response.status, body: await response.json() };
  };
  const put = (body: object) =>
    call(
      "putRepository",
      "PUT",
      { defaultBranch: "main", ...body },
      { provider: "github", owner: "acme", name: "shop" },
    );
  const stopped = () => {
    const { id } = f.job();
    f.delivered(id);
    const item = f.lead.ask({
      subject: { jobId: id },
      kind: "review",
      stops: ["spending"],
      question: "May it add the paid plan?",
      recommendation: "Yes.",
      reason: "It costs money.",
    });

    return { id, item };
  };

  return { ...f, audit, call, read, put, stopped };
}

test("every action needs a signed-in owner, and every change a trusted origin", async () => {
  const changes: [Action, string][] = [
    ["setLead", "PUT"],
    ["allowLeadItem", "POST"],
    ["replyToLeadItem", "POST"],
    ["handOverGoal", "POST"],
  ];
  const out = setup({ signedIn: false });
  for (const [action, method] of [["getLead", "GET"], ...changes] as [Action, string][]) {
    expect((await out.call(action, method)).status, action).toBe(401);
  }
  const elsewhere = setup({ trusted: false });
  for (const [action, method] of changes) {
    expect((await elsewhere.call(action, method)).status, action).toBe(403);
  }
  expect((await elsewhere.call("getLead", "GET")).status).toBe(200);
});

test("the list shows what waits for the owner, with the job it is about", async () => {
  const f = setup();
  const { id, item } = f.stopped();
  const goal = f.planned();
  f.lead.ask({ subject: { goalId: goal.id }, kind: "plan", question: "Is this right?", reason: "r" });
  const { status, body } = await f.call("getLead", "GET");

  expect(status).toBe(200);
  expect(body.settings).toEqual({ paused: false, runsPerDay: 120 });
  expect(body.runsLeftToday).toBe(120);
  expect(body.items).toMatchObject([
    {
      id: item,
      subject: { jobId: id },
      title: "Add a basket",
      jobNumber: f.jobs.get(id)!.number,
      question: "May it add the paid plan?",
      recommendation: "Yes.",
      stops: ["spending"],
    },
    { subject: { goalId: goal.id }, title: "A shop", jobNumber: null, stops: [] },
  ]);
});

test("allowing lets through what the item showed; a reply never does", async () => {
  const f = setup();
  const { id, item } = f.stopped();
  expect((await f.call("allowLeadItem", "POST", undefined, { id: item })).status).toBe(200);
  expect(f.lead.allowedFor({ jobId: id }).stops).toEqual(["spending"]);
  // It is settled now.
  expect((await f.call("allowLeadItem", "POST", undefined, { id: item })).status).toBe(409);

  const second = f.stopped();
  const reply = await f.call("replyToLeadItem", "POST", { text: "Yes, go ahead." }, { id: second.item });
  expect(reply.status).toBe(200);
  expect(f.lead.allowedFor({ jobId: second.id }).stops).toEqual([]);
  expect((await f.call("replyToLeadItem", "POST", { text: " " }, { id: f.stopped().item })).status).toBe(400);
  expect((await f.call("replyToLeadItem", "POST", { text: "x" }, { id: randomUUID() })).status).toBe(404);
  expect(f.audit.timeline({}).map((entry) => entry.action)).toEqual(
    expect.arrayContaining(["lead.allowed", "lead.replied"]),
  );
});

test("an item without a stop has nothing to allow", async () => {
  const f = setup();
  const { id } = f.job();
  const item = f.lead.ask({ subject: { jobId: id }, kind: "failure", question: "What now?", reason: "r" });
  expect((await f.call("allowLeadItem", "POST", undefined, { id: item })).status).toBe(409);
});

test("pausing drops the runs and cancels the merges the lead started", async () => {
  const f = setup();
  const { id } = f.job();
  f.delivered(id);
  f.jobs.approveMerge(id, f.jobs.get(id)!.version, { by: "lead" });
  const reviewed = f.job("Another");
  f.delivered(reviewed.id);
  const run = f.lead.queueRun({
    subject: { jobId: reviewed.id },
    kind: "review",
    version: f.jobs.get(reviewed.id)!.version,
    material: { title: "Another", small: false, sections: [] },
  })!;

  const { status, body } = await f.call("setLead", "PUT", { paused: true });
  expect(status).toBe(200);
  expect(body.settings.paused).toBe(true);
  expect(f.lead.run(run)?.state).toBe("dropped");
  expect(f.db.prepare("SELECT merge_until FROM job_deliveries WHERE job_id = ?").get(id)).toEqual({
    merge_until: null,
  });
  expect((await f.call("setLead", "PUT", { runsPerDay: 5 })).body.settings).toEqual({ paused: true, runsPerDay: 5 });
  expect((await f.call("setLead", "PUT", { runsPerDay: 0 })).status).toBe(400);
});

test("a plan the owner wrote about is handed over", async () => {
  const f = setup();
  const goal = f.planned();
  f.goals.say(goal.id, "Make it smaller.");
  f.writePlan(goal.id, { summary: "Smaller.", jobs: [{ title: "Add a small basket" }] });
  expect(f.lead.work().needs).toEqual([]);
  expect((await f.call("handOverGoal", "POST", undefined, { id: goal.id })).status).toBe(204);
  expect(f.lead.work().needs).toMatchObject([{ kind: "plan", subject: { goalId: goal.id } }]);
  expect((await f.call("handOverGoal", "POST", undefined, { id: randomUUID() })).status).toBe(404);
});

test("the lead is switched on for a repository, with its agent, and only where work merges by itself", async () => {
  const f = setup({}, { on: false });
  const on = await f.put({ lead: { enabled: true, agent: { provider: "claude", model: "opus", effort: "high" } } });
  expect(on.status).toBe(200);
  expect(on.body.repository).toMatchObject({
    lead: true,
    leadAgent: { provider: "claude", model: "opus", effort: "high" },
  });
  expect(f.audit.timeline({})[0].summary).toBe("Turned on the lead agent for acme/shop");
  // An agent that is switched off in Settings cannot lead.
  expect((await f.put({ lead: { enabled: true, agent: { provider: "codex" } } })).status).toBe(409);
  expect((await f.put({ lead: { enabled: true, agent: null } })).body.repository.leadAgent).toBeNull();

  expect((await f.put({ deliveryMode: "open_pr" })).body.repository.lead).toBe(false);
  const refused = await f.put({ lead: { enabled: true } });
  expect(refused.status).toBe(409);
  expect(refused.body.error.code).toBe("lead_unavailable");
});

test("switching it off for a repository drops its runs at once", async () => {
  const f = setup();
  const { id } = f.job();
  f.delivered(id);
  const run = f.lead.queueRun({
    subject: { jobId: id },
    kind: "review",
    version: f.jobs.get(id)!.version,
    material: { title: "x", small: false, sections: [] },
  })!;
  expect((await f.put({ lead: { enabled: false } })).body.repository.lead).toBe(false);
  expect(f.lead.run(run)?.state).toBe("dropped");
});

test("a job's and a goal's decisions can be read, and the list marks jobs the lead has or that wait for you", async () => {
  const f = setup();
  const { id } = f.job();
  f.delivered(id);

  const read = (query: string) => f.read("listLeadDecisions", query);
  expect(await read(`jobId=${id}`)).toEqual({ status: 200, body: { decisions: [] } });
  expect((await read(`goalId=${f.planned().id}`)).status).toBe(200);
  expect((await read("")).status).toBe(400);
  expect((await read(`jobId=${id}&goalId=${id}`)).status).toBe(400);

  expect((await f.read("listJobs", "")).body.jobs.find((job: { id: string }) => job.id === id)).toMatchObject({
    withLead: true,
  });
  expect((await f.call("getJob", "GET", undefined, { id })).body.job).toMatchObject({ withLead: true });
});
