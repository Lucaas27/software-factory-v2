import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { z } from "zod";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthProviders } from "../src/auth/providers.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuthHttp } from "../src/server/auth/http.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { IdempotencyConflictError, JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SessionStore } from "../src/storage/sessions.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const config = parseAuthConfig({
  publicOrigin: "https://factory.example",
  sessionSecret: randomBytes(32).toString("base64url"),
  github: { clientId: "client", clientSecret: "secret", allowedUserId: "12345" },
});

function request(
  method: string,
  path: string,
  options: { token?: string; origin?: string; body?: unknown; idempotencyKey?: string } = {},
): Request {
  const headers = new Headers();

  if (options.token) {
    headers.set("cookie", `__Host-factory_session=${options.token}`);
  }
  if (options.origin) {
    headers.set("origin", options.origin);
  }
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
  }
  if (options.idempotencyKey) {
    headers.set("idempotency-key", options.idempotencyKey);
  }

  return new Request(`https://factory.example${path}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

test("admin operations require a session and same-origin writes, with safe job retries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-admin-api-"));
  const path = join(dir, "factory.sqlite");
  const sessions = new SessionStore(path);
  const jobs = new JobStore(path);
  const repositories = new RepositoryStore(path);
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);
  const claims = new ClaimStore(path);
  const auth = new AuthHttp(config, new AuthProviders(config, sessions), sessions);
  const handle = createAdminApi({
    auth,
    jobs,
    repositories,
    workers,
    settings,
    isIdempotencyConflict: (error) => error instanceof IdempotencyConflictError,
  });

  try {
    const token = sessions.createForVerifiedIdentity(config, { provider: "github", subject: "12345" }).token;
    const repoParams = { provider: "github", owner: "owner", name: "repo" };
    const repoBody = { defaultBranch: "main" };
    expect((await handle("listJobs", request("GET", "/api/v1/jobs"))).status).toBe(401);
    expect((await handle("listWorkers", request("GET", "/api/v1/workers"))).status).toBe(401);
    expect((await handle("getSettings", request("GET", "/api/v1/settings"))).status).toBe(401);
    expect(
      (
        await handle(
          "putRepository",
          request("PUT", "/", {
            token,
            origin: "https://attacker.example",
            body: repoBody,
          }),
          repoParams,
        )
      ).status,
    ).toBe(403);
    const currentSettings = await handle("getSettings", request("GET", "/", { token }));
    expect(currentSettings.status).toBe(200);
    const current = z
      .object({
        settings: z.object({ version: z.number(), maxConcurrent: z.number() }),
      })
      .parse(await currentSettings.json()).settings;
    const update = { version: current.version, maxConcurrent: 1, enabledProviders: ["claude"] };
    expect(
      (
        await handle(
          "updateSettings",
          request("PUT", "/", {
            token,
            origin: "https://attacker.example",
            body: update,
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handle(
          "updateSettings",
          request("PUT", "/", {
            token,
            origin: config.publicOrigin,
            body: update,
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await handle(
          "updateSettings",
          request("PUT", "/", {
            token,
            origin: config.publicOrigin,
            body: update,
          }),
        )
      ).status,
    ).toBe(409);

    const saved = await handle(
      "putRepository",
      request("PUT", "/", {
        token,
        origin: config.publicOrigin,
        body: repoBody,
      }),
      repoParams,
    );
    expect(saved.status).toBe(200);
    const repository = z
      .object({ repository: z.object({ id: z.string().uuid() }) })
      .parse(await saved.json()).repository;
    expect(
      (
        await handle(
          "putRepository",
          request("PUT", "/", {
            token,
            origin: config.publicOrigin,
            body: { defaultBranch: "other" },
          }),
          repoParams,
        )
      ).status,
    ).toBe(409);

    const payload = {
      repositoryId: repository.id,
      title: "Test job",
      description: "",
      provider: "claude",
      workerId: null,
    };
    const idempotencyKey = randomUUID();
    const createOptions = { token, origin: config.publicOrigin, body: payload, idempotencyKey };
    const created = await handle("createJob", request("POST", "/", createOptions));
    const first = z
      .object({ job: z.object({ id: z.string().uuid() }), created: z.boolean() })
      .parse(await created.json());
    expect(created.status).toBe(201);
    expect(first.created).toBe(true);

    const jobParams = { id: first.job.id };
    const firstVersion = { version: 1, state: "stopped" };
    expect((await handle("setJobState", request("PATCH", "/", { body: firstVersion }), jobParams)).status).toBe(401);
    expect(
      (
        await handle(
          "setJobState",
          request("PATCH", "/", {
            token,
            origin: "https://attacker.example",
            body: firstVersion,
          }),
          jobParams,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handle(
          "setJobState",
          request("PATCH", "/", {
            token,
            origin: config.publicOrigin,
            body: { ...firstVersion, version: 2 },
          }),
          jobParams,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await handle(
          "setJobState",
          request("PATCH", "/", {
            token,
            origin: config.publicOrigin,
            body: firstVersion,
          }),
          { id: randomUUID() },
        )
      ).status,
    ).toBe(404);
    const stopped = await handle(
      "setJobState",
      request("PATCH", "/", {
        token,
        origin: config.publicOrigin,
        body: firstVersion,
      }),
      jobParams,
    );
    expect(stopped.status).toBe(200);
    expect(
      z.object({ job: z.object({ state: z.literal("stopped"), version: z.literal(2) }) }).parse(await stopped.json())
        .job,
    ).toEqual({ state: "stopped", version: 2 });
    expect(
      (
        await handle(
          "setJobState",
          request("PATCH", "/", {
            token,
            origin: config.publicOrigin,
            body: { version: 2, state: "done" },
          }),
          jobParams,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await handle(
          "setJobState",
          request("PATCH", "/", {
            token,
            origin: config.publicOrigin,
            body: { version: 2, state: "queued" },
          }),
          jobParams,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await handle(
          "setJobState",
          request("PATCH", "/", {
            token,
            origin: config.publicOrigin,
            body: { version: 1, state: "stopped" },
          }),
          jobParams,
        )
      ).status,
    ).toBe(409);

    expect((await handle("getJobHandoff", request("GET", "/", {}), jobParams)).status).toBe(401);
    const noAttempt = await handle("getJobHandoff", request("GET", "/", { token }), jobParams);
    expect(noAttempt.status).toBe(200);
    expect(await noAttempt.json()).toEqual({ handoff: null });
    const lease = claims.claimNext({
      workerId: "worker-1",
      requestId: randomUUID(),
      providers: ["claude"],
    });
    expect(lease?.generation).toBe(1);
    const handoff = await handle("getJobHandoff", request("GET", "/", { token }), jobParams);
    const handoffText = await handoff.text();
    expect(handoff.status).toBe(200);
    expect(JSON.parse(handoffText)).toEqual({
      handoff: {
        workerId: "worker-1",
        generation: 1,
        branch: `chore/test-job-${first.job.id.slice(0, 8)}`,
        delivery: null,
      },
    });
    expect(handoffText).not.toContain("workspace");
    expect(
      (
        await handle(
          "setJobState",
          request("PATCH", "/", {
            token,
            origin: config.publicOrigin,
            body: { version: 4, state: "stopped" },
          }),
          jobParams,
        )
      ).status,
    ).toBe(409);

    const replay = await handle("createJob", request("POST", "/", createOptions));
    expect(replay.status).toBe(200);
    expect(z.object({ job: z.object({ id: z.string() }), created: z.boolean() }).parse(await replay.json())).toEqual({
      job: { id: first.job.id },
      created: false,
    });
    expect(
      (
        await handle(
          "createJob",
          request("POST", "/", {
            ...createOptions,
            body: { ...payload, title: "Different job" },
          }),
        )
      ).status,
    ).toBe(409);

    const list = await handle("listJobs", request("GET", "/?limit=1", { token }));
    expect(list.status).toBe(200);
    expect(z.object({ jobs: z.array(z.object({ id: z.string() })) }).parse(await list.json()).jobs).toEqual([
      { id: first.job.id },
    ]);
    expect((await handle("listJobs", request("GET", "/?cursor=", { token }))).status).toBe(400);

    const enrollment = await handle(
      "enrollWorker",
      request("POST", "/", {
        token,
        origin: config.publicOrigin,
        body: { name: "worker", providers: ["claude"] },
      }),
    );
    const issued = z
      .object({ worker: z.object({ id: z.string().uuid() }), token: z.string() })
      .parse(await enrollment.json());
    expect(enrollment.status).toBe(201);
    const workerList = await handle("listWorkers", request("GET", "/?limit=1", { token }));
    const workerListText = await workerList.text();
    expect(workerList.status).toBe(200);
    expect(workerList.headers.get("cache-control")).toBe("no-store");
    expect(workerListText).not.toContain(issued.token);
    expect(JSON.parse(workerListText).workers).toMatchObject([
      {
        id: issued.worker.id,
        status: "pending",
      },
    ]);
    expect((await handle("listWorkers", request("GET", "/?cursor=", { token }))).status).toBe(400);
    const revoked = await handle("revokeWorker", request("DELETE", "/", { token, origin: config.publicOrigin }), {
      id: issued.worker.id,
    });
    expect(revoked.status).toBe(204);
    expect(() => workers.redeemEnrollment(issued.token)).toThrow();
    sessions.revoke(token);
    expect((await handle("listJobs", request("GET", "/api/v1/jobs", { token }))).status).toBe(401);
  } finally {
    claims.close();
    settings.close();
    workers.close();
    repositories.close();
    jobs.close();
    sessions.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
