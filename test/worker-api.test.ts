import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { DesignStore } from "../src/storage/designs.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

function request(body: unknown, credential?: string): Request {
  return new Request("https://factory.example/api/v1/workers/claim", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(credential ? { authorization: `Bearer ${credential}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

test("worker API binds claims to credentials and rejects revoked workers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-worker-api-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const handle = createWorkerApi({ claims });

  try {
    const job = jobs.create({
      repositoryId: "github:owner/repo",
      title: "Work item",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    const enrollment = workers.issueEnrollment({ name: "worker", providers: ["claude"] });
    const { credential } = workers.redeemEnrollment(enrollment.token);

    const id = randomUUID();
    const claimed = await handle("claim", request({ requestId: id }, credential));
    const { lease, serverNow } = await claimed.json();
    expect(lease.job.id).toBe(job.id);
    expect(serverNow).toBeLessThan(lease.expiresAt);
    const replay = await handle("claim", request({ requestId: id }, credential));
    expect((await replay.json()).lease.attemptId).toBe(lease.attemptId);
    const reference = { attemptId: lease.attemptId, generation: lease.generation };
    expect((await handle("report", request({ ...reference, state: "working" }, credential))).status).toBe(200);
    const heartbeat = await handle("heartbeat", request(reference, credential));
    expect(heartbeat.status).toBe(200);
    const timing = await heartbeat.json();
    expect(timing.serverNow).toBeLessThan(timing.expiresAt);

    workers.revoke(enrollment.worker.id);
    const revoked = await handle("report", request({ ...reference, state: "failed" }, credential));
    expect(revoked.status).toBe(401);
    expect(jobs.get(job.id)?.state).toBe("working");
  } finally {
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker API rejects malformed and oversized requests without exposing errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-worker-api-invalid-"));
  const path = join(dir, "factory.sqlite");
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const handle = createWorkerApi({ claims });

  try {
    const unauthorized = await handle("claim", request({ requestId: randomUUID() }));
    expect(unauthorized.status).toBe(401);
    expect((await unauthorized.json()).error).toMatchObject({
      code: "unauthorized",
      retryable: false,
    });

    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const invalid = await handle("claim", request({ requestId: randomUUID(), extra: true }, credential));
    expect(invalid.status).toBe(400);
    const oversized = await handle("claim", request({ requestId: "a".repeat(9_000) }, credential));
    expect(oversized.status).toBe(413);
    const wrongMedia = await handle(
      "claim",
      new Request("https://factory.example", {
        method: "POST",
        headers: { authorization: `Bearer ${credential}` },
        body: "text",
      }),
    );
    expect(wrongMedia.status).toBe(415);
  } finally {
    workers.close();
    claims.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claims are limited to configured providers within the enrolled capabilities", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-worker-capabilities-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const handle = createWorkerApi({ claims });

  try {
    const codex = jobs.create({
      repositoryId: "repo",
      title: "Codex job",
      description: "",
      provider: "codex",
      workerId: null,
    }).job;
    const claude = jobs.create({
      repositoryId: "repo",
      title: "Claude job",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    const enrollment = workers.issueEnrollment({ name: "worker", providers: ["claude", "codex"] });
    const { credential } = workers.redeemEnrollment(enrollment.token);

    expect(
      (
        await handle(
          "claim",
          request(
            {
              requestId: randomUUID(),
              providers: ["claude", "copilot"],
            },
            credential,
          ),
        )
      ).status,
    ).toBe(403);
    expect((await handle("claim", request({ requestId: randomUUID(), providers: [] }, credential))).status).toBe(400);

    const requestId = randomUUID();
    const response = await handle(
      "claim",
      request(
        {
          requestId,
          providers: ["claude"],
        },
        credential,
      ),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).lease.job.id).toBe(claude.id);
    expect(jobs.get(codex.id)?.state).toBe("queued");
    expect(
      (
        await handle(
          "claim",
          request(
            {
              requestId,
              providers: ["codex"],
            },
            credential,
          ),
        )
      ).status,
    ).toBe(409);
  } finally {
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const encode = (text: string) => Buffer.from(text).toString("base64");
const designPack: Record<string, string> = {
  "index.html": '<a href="home.html">Home</a>',
  "home.html": "<p>Hi</p>",
  "brief.md": "# Brief",
  "flow.md": "# Flow",
  "style.md": "# Style",
  "tokens.json": "{}",
};
const designPlan = {
  summary: "A shop for plants.",
  brief: "# Plants",
  phases: [
    { title: "The app with sample data", description: "Every screen, with sample plants.", sampleApp: true },
    { title: "Accounts", description: "People sign in." },
  ],
};

async function designFactory(run: (f: Awaited<ReturnType<typeof openDesignFactory>>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "factory-worker-design-"));
  const f = await openDesignFactory(join(dir, "factory.sqlite"));

  try {
    await run(f);
  } finally {
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function openDesignFactory(path: string) {
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const repositories = new RepositoryStore(path);
  const goals = new GoalStore(path);
  const designs = new DesignStore(path);
  const handle = createWorkerApi({ claims });
  const repository = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: ["claude"] }).token);
  const claim = async () => {
    const { lease } = await (await handle("claim", request({ requestId: randomUUID() }, credential))).json();
    return { attemptId: lease.attemptId as string, generation: lease.generation as number };
  };
  const send = (action: "design" | "report", body: object) => handle(action, request(body, credential));
  const finish = async (reference: object, plan: object = designPlan) => {
    await send("report", { ...reference, state: "working" });
    await send("report", { ...reference, state: "verifying" });
    return send("report", { ...reference, state: "ready", plan });
  };

  return {
    path,
    jobs,
    goals,
    designs,
    repository,
    claim,
    send,
    finish,
    close: () => {
      designs.close();
      goals.close();
      repositories.close();
      workers.close();
      claims.close();
      jobs.close();
    },
  };
}

test("a design file is taken only from a designing planner, and checked as it arrives", () =>
  designFactory(async ({ jobs, goals, designs, repository, claim, send }) => {
    jobs.create({ repositoryId: repository.id, title: "Code", description: "", provider: "claude", workerId: null });
    const coder = await claim();
    const refused = await send("design", { ...coder, path: "index.html", data: encode("<p>Hi</p>") });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatchObject({ code: "not_designing" });

    const goal = goals.create({
      repositoryId: repository.id,
      title: "Plants",
      provider: "claude",
      product: true,
      design: "existing",
    });
    const planner = await claim();
    expect((await send("design", { ...planner, path: "home.html", data: encode("<p>Hi</p>") })).status).toBe(200);

    const script = await send("design", { ...planner, path: "home.html", data: encode("<script>x</script>") });
    expect(script.status).toBe(400);
    expect((await script.json()).error).toMatchObject({ code: "invalid_design" });
    expect((await send("design", { ...planner, path: "../home.html", data: encode("x") })).status).toBe(400);
    expect(designs.latest(goal.id)).toBeNull();
  }));

test("a designing planner's report makes its staged pack the next version", () =>
  designFactory(async ({ goals, designs, repository, claim, send, finish }) => {
    const goal = goals.create({
      repositoryId: repository.id,
      title: "Plants",
      provider: "claude",
      product: true,
      design: "existing",
    });
    const planner = await claim();
    for (const [path, text] of Object.entries(designPack)) {
      expect((await send("design", { ...planner, path, data: encode(text) })).status).toBe(200);
    }
    expect(designs.latest(goal.id)).toBeNull();

    expect((await finish(planner)).status).toBe(200);
    expect(designs.latest(goal.id)).toBe(1);
    expect(designs.files(goal.id, 1).map((file) => file.path)).toEqual(Object.keys(designPack).sort());
    expect(goals.latestPlan(goal.id)).toMatchObject({ plan: { summary: designPlan.summary } });

    // The run is finished, so nothing more can be added to it.
    const late = await send("design", { ...planner, path: "more.html", data: encode("<p>More</p>") });
    expect(late.status).toBe(409);
  }));

test("a planner is never ready with a plan whose design is not sealed: the report is one step", () =>
  designFactory(async ({ path, jobs, goals, designs, repository, claim, send, finish }) => {
    const goal = goals.create({
      repositoryId: repository.id,
      title: "Plants",
      provider: "claude",
      product: true,
      design: "existing",
    });
    const planner = await claim();
    for (const [file, text] of Object.entries(designPack)) {
      await send("design", { ...planner, path: file, data: encode(text) });
    }
    // Sealing fails, so nothing of the report may stay: no plan, no version, and the planner not ready.
    const db = openDatabase(path);
    db.exec(`CREATE TRIGGER no_seal BEFORE UPDATE OF design_version ON goal_plans
      BEGIN SELECT RAISE(ABORT, 'no seal'); END`);
    db.close();
    expect((await finish(planner)).status).toBe(500);
    expect(goals.latestPlan(goal.id)).toBeNull();
    expect(designs.latest(goal.id)).toBeNull();
    expect(jobs.get(goal.plannerJobId!)?.state).not.toMatch(/ready|done/);
  }));

test("a broken pack is refused at the report, and the plan is still kept", () =>
  designFactory(async ({ jobs, goals, designs, repository, claim, send, finish }) => {
    const goal = goals.create({
      repositoryId: repository.id,
      title: "Plants",
      provider: "claude",
      product: true,
      design: "existing",
    });
    const planner = await claim();
    await send("design", { ...planner, path: "home.html", data: encode("<p>Hi</p>") });

    const response = await finish(planner);
    expect(response.status).toBe(200);
    expect(jobs.get(goal.plannerJobId!)?.state).toBe("done");
    expect(designs.latest(goal.id)).toBeNull();
    expect(goals.latestPlan(goal.id)).toMatchObject({ plan: { summary: designPlan.summary } });
    expect(jobs.notes(goal.plannerJobId!).map((note) => note.text)).toContain("The design pack was refused.");
  }));

test("an existing repository planned without a design has nothing to seal", () =>
  designFactory(async ({ jobs, goals, designs, repository, claim, finish }) => {
    const goal = goals.create({
      repositoryId: repository.id,
      title: "Plants",
      provider: "claude",
      product: true,
      design: "existing",
    });
    const planner = await claim();

    expect((await finish(planner)).status).toBe(200);
    expect(designs.latest(goal.id)).toBeNull();
    expect(jobs.notes(goal.plannerJobId!).map((note) => note.text)).not.toContain("The design pack was refused.");
  }));
