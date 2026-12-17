import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { type AgentRun, AgentTimeoutError, type RunnerConfiguration } from "../src/agents/runner.ts";
import { leadLimits } from "../src/lead/decision.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { RepositorySecretStore } from "../src/storage/repository-secrets.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { executeOneJob } from "../src/workers/execution.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) {
    clean();
  }
  cleanLead();
});

const head = "c".repeat(40);
const stops = { release: false, spending: false, access: false, data_deletion: false, product_change: false };
const merge = { action: "merge", reason: "It does what the ticket asks.", stops };

function open(options: { secretKey?: Buffer } = {}) {
  const f = openLead();
  const claims = new ClaimStore(f.path, { now: () => f.clock.now, ...options });
  const workers = new WorkerCredentialStore(f.path);
  const enroll = (name: string) =>
    workers.redeemEnrollment(workers.issueEnrollment({ name, providers: ["claude"] }).token).credential;
  const credential = enroll("worker");
  cleanups.push(() => {
    claims.close();
    workers.close();
  });
  const claim = (lane?: "lead") => claims.claimForCredential(credential, randomUUID(), undefined, lane);
  /** Queues a lead run that reviews a delivered job, with these screenshots kept as its proofs. */
  const review = (small = false, shots: { name: string; bytes: Buffer }[] = []) => {
    const job = f.job();
    const generation = f.delivered(job.id, { headSha: head });
    const images = shots.map(({ name, bytes }) => {
      const proofId = randomUUID();
      f.db
        .prepare(`
        INSERT INTO job_proofs (id, job_id, generation, name, kind, type, size, content, created_at)
        VALUES (?, ?, ?, ?, 'image', 'image/png', ?, ?, ?)
      `)
        .run(proofId, job.id, generation, name, bytes.byteLength, bytes, Date.now());
      return { name, proofId };
    });
    const proofs = images.map(({ name }) => `${name}: a picture, in images/${name}`).join("\n\n");
    const id = f.lead.queueRun({
      subject: { jobId: job.id },
      kind: "review",
      version: f.jobs.get(job.id)!.version,
      generation,
      headSha: head,
      material: {
        title: job.title,
        small,
        sections: [
          { heading: "Ticket", text: "Add a basket" },
          ...(proofs ? [{ heading: "Proofs the agent kept", text: proofs }] : []),
        ],
        images,
      },
    })!;
    const stored = () =>
      String((f.db.prepare("SELECT material FROM lead_runs WHERE id = ?").get(id) as { material: string }).material);

    return { id, job, runJob: f.lead.run(id)!.jobId, images, stored };
  };

  return { ...f, claims, credential, claim, review };
}

test("the lead's lane claims only lead runs, and the others never do", () => {
  const f = open();
  const { runJob } = f.review();
  const build = f.job("Something to build");

  expect(f.claim()?.job.id).toBe(build.id);
  expect(f.claim()).toBeNull();
  expect(f.claim("lead")?.job.id).toBe(runJob);
  f.job("Something else to build");
  expect(f.claim("lead")).toBeNull();
});

test("a lead run starts while every build place is busy, and takes none of them", () => {
  const f = open();
  f.job("One");
  f.job("Two");
  expect(f.claim()).not.toBeNull();
  const { runJob } = f.review();
  expect(f.claim("lead")?.job.id).toBe(runJob);
  // Two builds at once are allowed, and the lead's run is not one of them.
  expect(f.claim()).not.toBeNull();
  f.job("Three");
  expect(f.claim()).toBeNull();
});

test("one lead run at a time", () => {
  const f = open();
  f.review();
  f.review();
  expect(f.claim("lead")).not.toBeNull();
  expect(f.claim("lead")).toBeNull();
});

test("a lead run is given its material and the commit, and no secret or delivery", () => {
  const secretKey = randomBytes(32);
  const f = open({ secretKey });
  const secrets = new RepositorySecretStore(f.path, { secretKey });
  cleanups.push(() => secrets.close());
  secrets.set(f.repository.id, "API_TOKEN", "zzqq-lead-secret");
  f.review();
  const lease = f.claim("lead")!;

  expect(lease.lead).toEqual({
    kind: "review",
    headSha: head,
    material: {
      title: "Add a basket",
      small: false,
      sections: [{ heading: "Ticket", text: "Add a basket" }],
      images: [],
    },
  });
  expect(lease).toMatchObject({ environment: {}, secretNames: [], feedback: null, plan: null, deliveryMode: "manual" });
  for (const name of ["mcp", "proxy", "withheld", "continues", "conflict"]) {
    expect(lease).not.toHaveProperty(name);
  }
  expect(JSON.stringify(lease)).not.toContain("zzqq-lead-secret");

  f.job("Build");
  expect(f.claim()).toMatchObject({ lead: null, environment: { API_TOKEN: "zzqq-lead-secret" } });
});

/** Runs the lead's lane once, with an agent that writes these files, one per run. */
async function execute(
  f: ReturnType<typeof open>,
  answers: (string | Error | null)[],
  during: (config: RunnerConfiguration) => void = () => {},
) {
  const api = createWorkerApi({ claims: f.claims, now: () => f.clock.now });
  const dir = mkdtempSync(join(tmpdir(), "factory-lead-run-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const configs: RunnerConfiguration[] = [];
  const prompts: string[] = [];
  const actions: string[] = [];
  const createWorkspace = vi.fn(async () => ({ path: join(dir, "job"), branch: "chore/lead", commit: head }));
  const refused = vi.fn(async (): Promise<never> => {
    throw new Error("A lead run must not get here");
  });
  const onClaimed = vi.fn(async () => {});
  const result = executeOneJob({
    apiUrl: "http://127.0.0.1:3000",
    credential: f.credential,
    lane: "lead",
    repositories: new Map([
      [f.repository.id, { repositoryPath: "/repo", workspaceRoot: dir, baseCommit: "b".repeat(40) }],
    ]),
    runner: { executable: "agent", env: { PATH: "/bin" }, timeoutMs: 1_800_000, maxOutputBytes: 10_000 },
    supportedProviders: ["claude"],
    platform: "linux",
    safetyMarginMs: 100,
    inspectRepositoryConfig: async () => [],
    onClaimed,
    createWorkspace,
    verify: refused,
    runCheck: refused,
    deliver: refused,
    listCommits: refused,
    isUnchanged: refused,
    publish: { tokens: { github: "zzqq-publish-token" } },
    fetch: (async (input: string, init: RequestInit) => {
      const action = input.split("/").pop() as Parameters<typeof api>[0];
      actions.push(action);
      return api(action, new Request(input, init));
    }) as typeof fetch,
    start: async (config, prompt): Promise<AgentRun> => {
      const answer = answers[configs.length];
      configs.push(config);
      prompts.push(prompt);
      during(config);
      if (typeof answer === "string") {
        writeFileSync(config.env!.FACTORY_DECISION_FILE!, answer);
      }
      return {
        completion:
          answer instanceof Error
            ? Promise.reject(answer)
            : Promise.resolve({ sessionId: "s", stdout: "", stderr: "" }),
        stop: async () => {},
      };
    },
  });

  return { result, configs, prompts, actions, createWorkspace, onClaimed };
}

test("the decision is kept, from a workspace at the commit it looked at, and nothing is checked or sent", async () => {
  const f = open();
  const { id, runJob } = f.review();
  const run = await execute(f, [JSON.stringify(merge)]);

  await expect(run.result).resolves.toMatchObject({ status: "ready", jobId: runJob });
  expect(run.createWorkspace).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ commit: head }));
  expect(f.lead.run(id)).toMatchObject({ state: "reported", decision: merge });
  expect(f.jobs.get(runJob)?.state).toBe("done");
  expect(run.actions).not.toContain("proof");
  expect(run.configs[0].timeoutMs).toBeLessThanOrEqual(leadLimits.runMs);
  // No branch of it is kept for later.
  expect(run.onClaimed).toHaveBeenCalledWith(expect.objectContaining({ repository: [] }));
  const given = Object.keys(run.configs[0].env!).filter((name) => name.startsWith("FACTORY_"));
  expect(given.sort()).toEqual(["FACTORY_DECISION_FILE", "FACTORY_PROGRESS_FILE"]);
  expect(JSON.stringify(run.configs)).not.toContain("zzqq-publish-token");
  expect(run.prompts[0]).toContain("Add a basket");
});

test("the agent does not start inside the work it reviews, whose own settings and hooks would load", async () => {
  const f = open();
  f.review();
  const run = await execute(f, [JSON.stringify(merge)]);
  await run.result;
  const { path: checkout } = await run.createWorkspace.mock.results[0].value;
  const [config] = run.configs;
  expect(config.cwd).not.toBe(checkout);
  expect(config.cwd.startsWith(`${checkout}/`)).toBe(false);
  expect(checkout.startsWith(`${config.cwd}/`)).toBe(false);
  expect(config.outsideRepository).toBe(true);
  expect(run.prompts[0]).toContain(checkout);
});

const homeShot = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
const cartShot = Buffer.from([0xff, 0xd8, 0xff, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

test("the screenshots are in images/ beside the lead while it runs, and gone after", async () => {
  const f = open();
  f.review(false, [
    { name: "after-home.png", bytes: homeShot },
    { name: "cart.jpg", bytes: cartShot },
  ]);
  const seen: Record<string, Buffer> = {};
  const run = await execute(f, [JSON.stringify(merge)], (config) => {
    for (const name of readdirSync(join(config.cwd, "images"))) {
      seen[name] = readFileSync(join(config.cwd, "images", name));
    }
  });

  await expect(run.result).resolves.toMatchObject({ status: "ready" });
  expect(seen).toEqual({ "after-home.png": homeShot, "cart.jpg": cartShot });
  expect(run.prompts[0]).toContain("The pull request's screenshots are in images/.");
  expect(run.prompts[0]).toContain("You start in a folder of its own beside it");
  expect(existsSync(join(run.configs[0].cwd, "images"))).toBe(false);
});

test("a run keeps which proofs its screenshots are, never their bytes, queued or finished", async () => {
  const f = open();
  const { id, stored } = f.review(false, [{ name: "after-home.png", bytes: homeShot }]);
  const base64 = homeShot.toString("base64");

  expect(stored()).not.toContain(base64);
  const run = await execute(f, [JSON.stringify(merge)]);
  await expect(run.result).resolves.toMatchObject({ status: "ready" });
  expect(f.lead.run(id)?.state).toBe("reported");
  expect(stored()).not.toContain(base64);
});

test("the lease carries the screenshots' bytes, and one whose proof is gone is only named", () => {
  const f = open();
  const { images } = f.review(false, [
    { name: "after-home.png", bytes: homeShot },
    { name: "after-cart.png", bytes: cartShot },
  ]);
  f.db.prepare("DELETE FROM job_proofs WHERE id = ?").run(images[1].proofId);
  const { material } = f.claim("lead")!.lead!;

  expect(material.images).toEqual([{ name: "after-home.png", data: homeShot.toString("base64") }]);
  const proofs = material.sections.find((section) => section.heading === "Proofs the agent kept")!.text;
  expect(proofs).toContain("after-home.png: a picture, in images/after-home.png");
  expect(proofs).toContain("after-cart.png: a picture, which is not shown here");
});

test("screenshots that cannot be written leave the lead to review without them", async () => {
  const f = open();
  const { id, runJob, stored } = f.review(false, [
    { name: "after-home.png", bytes: homeShot },
    { name: "after-cart.png", bytes: cartShot },
  ]);
  // Two files of one name: the second cannot be written.
  f.db
    .prepare("UPDATE lead_runs SET material = ? WHERE id = ?")
    .run(stored().replaceAll("after-cart.png", "after-home.png"), id);
  let made = true;
  const run = await execute(f, [JSON.stringify(merge)], (config) => {
    made = existsSync(join(config.cwd, "images"));
  });

  await expect(run.result).resolves.toMatchObject({ status: "ready" });
  expect(made).toBe(false);
  expect(run.prompts[0]).not.toContain("images/");
  expect(run.prompts[0]).toContain("You start in an empty folder beside it");
  expect(f.jobs.notes(runJob).map((note) => note.text)).toContain(
    "The screenshots could not be given to the lead, so it reviews without them.",
  );
});

test("a review without screenshots gets no images folder", async () => {
  const f = open();
  f.review();
  let made = true;
  const run = await execute(f, [JSON.stringify(merge)], (config) => {
    made = existsSync(join(config.cwd, "images"));
  });
  await run.result;
  expect(made).toBe(false);
  expect(run.prompts[0]).not.toContain("images/");
});

test("a small change is reviewed with low effort", async () => {
  const f = open();
  f.review(true);
  const run = await execute(f, [JSON.stringify(merge)]);
  await run.result;
  expect(run.configs[0].effort).toBe("low");
});

test("a decision that is not valid gets one more try", async () => {
  const f = open();
  const { id } = f.review();
  const run = await execute(f, [JSON.stringify({ ...merge, action: "approve" }), JSON.stringify(merge)]);

  await expect(run.result).resolves.toMatchObject({ status: "ready" });
  expect(run.prompts[1]).toContain("action");
  expect(f.lead.run(id)?.state).toBe("reported");
});

test("a second invalid decision fails the run", async () => {
  const f = open();
  const { id, runJob } = f.review();
  const run = await execute(f, ["not json", null]);

  await expect(run.result).resolves.toMatchObject({ status: "failed" });
  expect(run.prompts).toHaveLength(2);
  expect(f.jobs.get(runJob)?.state).toBe("failed");
  expect(f.lead.run(id)?.state).toBe("queued");
});

test("a lead run that ran out of time fails, so that only the lead's own rule tries it again", async () => {
  const f = open();
  const { runJob } = f.review();
  const run = await execute(f, [new AgentTimeoutError()]);

  await run.result.catch(() => {});
  expect(f.jobs.get(runJob)?.state).toBe("failed");
});

test("only a lead run can report a decision, and it cannot finish without one", () => {
  const f = open();
  const build = f.job("Build");
  f.review();
  const move = (lane: "lead" | undefined) => {
    const lease = f.claim(lane)!;
    const reference = { attemptId: lease.attemptId, generation: lease.generation };
    f.claims.reportForCredential(f.credential, reference, "working");
    f.claims.reportForCredential(f.credential, reference, "verifying");
    return reference;
  };
  const ready = (reference: { attemptId: string; generation: number }, decision?: unknown) =>
    f.claims.reportForCredential(
      f.credential,
      reference,
      "ready",
      undefined,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      decision,
    );
  const lead = move("lead");
  expect(() => ready(lead)).toThrow();
  expect(() => ready(lead, { ...merge, action: "approve" })).toThrow();
  const other = move(undefined);
  expect(() => ready(other, merge)).toThrow();
  expect(f.jobs.get(build.id)?.state).toBe("verifying");
});

test("a setting of 32 from before leaves the last place to the lead", () => {
  const f = open();
  f.db.prepare("UPDATE execution_settings SET max_concurrent = 32").run();
  const settings = new SettingsStore(f.path);
  cleanups.push(() => settings.close());
  expect(settings.get().maxConcurrent).toBe(31);
  expect(() => settings.update({ version: settings.get().version, maxConcurrent: 32, enabledProviders: [] })).toThrow();
});
