import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { z } from "zod";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthProviders } from "../src/auth/providers.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuthHttp } from "../src/server/auth/http.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import {
  DependenciesLockedError,
  DependencyCycleError,
  DependencyNotFoundError,
  IdempotencyConflictError,
  JobNotFoundError,
  JobStore,
} from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SessionStore } from "../src/storage/sessions.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const base = {
  repositoryId: "github:owner/repo",
  title: "Job",
  description: "",
  provider: "claude" as const,
  workerId: null,
};

function withDatabase(run: (path: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-dependencies-"));

  return Promise.resolve(run(join(dir, "factory.sqlite"))).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function setState(path: string, id: string, state: string): void {
  const db = new DatabaseSync(path);

  try {
    db.prepare("UPDATE jobs SET state = ? WHERE id = ?").run(state, id);
  } finally {
    db.close();
  }
}

test("a job stores what it waits for, and rejects a missing, repeated or excessive list", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);

    try {
      const first = jobs.create({ ...base, title: "First" }).job;
      const second = jobs.create({ ...base, title: "Second", dependsOn: [first.id] }).job;

      expect(jobs.dependencyIds(second.id)).toEqual([first.id]);
      expect(jobs.dependencyIds(first.id)).toEqual([]);
      expect(() => jobs.create({ ...base, dependsOn: [randomUUID()] })).toThrow(DependencyNotFoundError);
      expect(() => jobs.create({ ...base, dependsOn: [first.id, first.id] })).toThrow();
      expect(() => jobs.create({ ...base, dependsOn: ["not-a-uuid"] })).toThrow();
      expect(() => jobs.create({ ...base, dependsOn: Array.from({ length: 11 }, () => randomUUID()) })).toThrow();
      // A failed creation leaves no half-made job behind.
      expect(jobs.list({ limit: 100 }).jobs).toHaveLength(2);
    } finally {
      jobs.close();
    }
  }));

test("waitsFor lists only unfinished dependencies", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);

    try {
      const first = jobs.create({ ...base, title: "First" }).job;
      const second = jobs.create({ ...base, title: "Second" }).job;
      const third = jobs.create({ ...base, title: "Third", dependsOn: [first.id, second.id] }).job;

      expect(jobs.waitsFor([third.id, first.id]).get(third.id)).toEqual([
        { id: first.id, number: 1, title: "First", state: "queued" },
        { id: second.id, number: 2, title: "Second", state: "queued" },
      ]);
      expect(jobs.waitsFor([first.id]).has(first.id)).toBe(false);
      expect(jobs.waitsFor([]).size).toBe(0);

      setState(path, first.id, "done");
      expect(jobs.waitsFor([third.id]).get(third.id)).toEqual([
        { id: second.id, number: 2, title: "Second", state: "queued" },
      ]);

      setState(path, second.id, "failed");
      expect(jobs.waitsFor([third.id]).get(third.id)).toEqual([
        { id: second.id, number: 2, title: "Second", state: "failed" },
      ]);

      setState(path, second.id, "done");
      expect(jobs.waitsFor([third.id]).has(third.id)).toBe(false);
    } finally {
      jobs.close();
    }
  }));

test("changing what a job waits for refuses circles, self-reference, missing jobs and jobs that are not queued", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);

    try {
      const a = jobs.create({ ...base, title: "A" }).job;
      const b = jobs.create({ ...base, title: "B", dependsOn: [a.id] }).job;
      const c = jobs.create({ ...base, title: "C", dependsOn: [b.id] }).job;

      // A waiting for C would close the circle A, C, B, A.
      expect(() => jobs.setDependencies(a.id, [c.id])).toThrow(DependencyCycleError);
      expect(() => jobs.setDependencies(a.id, [b.id])).toThrow(DependencyCycleError);
      expect(() => jobs.setDependencies(a.id, [a.id])).toThrow(DependencyCycleError);
      expect(() => jobs.setDependencies(a.id, [randomUUID()])).toThrow(DependencyNotFoundError);
      expect(() => jobs.setDependencies(randomUUID(), [])).toThrow(JobNotFoundError);
      expect(jobs.dependencyIds(a.id)).toEqual([]);

      expect(jobs.setDependencies(c.id, [a.id, b.id]).sort()).toEqual([a.id, b.id].sort());
      expect(jobs.setDependencies(c.id, [])).toEqual([]);
      // Shared dependencies are not a circle.
      expect(jobs.setDependencies(c.id, [a.id])).toEqual([a.id]);

      setState(path, c.id, "working");
      expect(() => jobs.setDependencies(c.id, [])).toThrow(DependenciesLockedError);
    } finally {
      jobs.close();
    }
  }));

test("a manual job replay with different dependencies conflicts, and the same ones replay", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);

    try {
      const first = jobs.create({ ...base, title: "First" }).job;
      const other = jobs.create({ ...base, title: "Other" }).job;
      const key = randomUUID();
      const created = jobs.createIdempotent({ ...base, dependsOn: [first.id] }, key);
      const replay = jobs.createIdempotent({ ...base, dependsOn: [first.id] }, key);

      expect(created.created).toBe(true);
      expect(replay.created).toBe(false);
      expect(replay.job.id).toBe(created.job.id);
      expect(() => jobs.createIdempotent({ ...base, dependsOn: [other.id] }, key)).toThrow(IdempotencyConflictError);
      expect(() => jobs.createIdempotent(base, key)).toThrow(IdempotencyConflictError);
      expect(jobs.dependencyIds(created.job.id)).toEqual([first.id]);
    } finally {
      jobs.close();
    }
  }));

test("a worker cannot claim a job until every job it waits for is done", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);
    const claims = new ClaimStore(path);
    const workers = new WorkerCredentialStore(path);

    try {
      const { credential } = workers.redeemEnrollment(
        workers.issueEnrollment({ name: "worker", providers: ["claude"] }).token,
      );
      const first = jobs.create({ ...base, title: "First" }).job;
      const second = jobs.create({ ...base, title: "Second", dependsOn: [first.id] }).job;

      const lease = claims.claimForCredential(credential, randomUUID(), ["claude"]);
      expect(lease?.job.id).toBe(first.id);
      // The second job is queued but blocked while the first is still running.
      expect(claims.claimForCredential(credential, randomUUID(), ["claude"])).toBeNull();
      expect(jobs.get(second.id)?.state).toBe("queued");

      // A dependency that failed does not release its dependents.
      setState(path, first.id, "failed");
      expect(claims.claimForCredential(credential, randomUUID(), ["claude"])).toBeNull();

      setState(path, first.id, "done");
      const next = claims.claimForCredential(credential, randomUUID(), ["claude"]);
      expect(next?.job.id).toBe(second.id);
    } finally {
      claims.close();
      workers.close();
      jobs.close();
    }
  }));

test("an unblocked job is claimed ahead of an older blocked one", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);
    const claims = new ClaimStore(path);
    const workers = new WorkerCredentialStore(path);

    try {
      const { credential } = workers.redeemEnrollment(
        workers.issueEnrollment({ name: "worker", providers: ["claude"] }).token,
      );
      const blocker = jobs.create({ ...base, title: "Blocker" }).job;
      setState(path, blocker.id, "working");
      const blocked = jobs.create({ ...base, title: "Blocked", dependsOn: [blocker.id] }).job;
      const free = jobs.create({ ...base, title: "Free" }).job;

      expect(blocked.createdAt <= free.createdAt).toBe(true);
      expect(claims.claimForCredential(credential, randomUUID(), ["claude"])?.job.id).toBe(free.id);
    } finally {
      claims.close();
      workers.close();
      jobs.close();
    }
  }));

const config = parseAuthConfig({
  publicOrigin: "https://factory.example",
  sessionSecret: randomBytes(32).toString("base64url"),
  github: { clientId: "client", clientSecret: "secret", allowedUserId: "12345" },
});

function request(method: string, path: string, options: { token?: string; origin?: string; body?: unknown } = {}) {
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
  if (method === "POST") {
    headers.set("idempotency-key", randomUUID());
  }

  return new Request(`https://factory.example${path}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

test("the job API shows what a job waits for and changes it safely", () =>
  withDatabase(async (path) => {
    const sessions = new SessionStore(path);
    const jobs = new JobStore(path);
    const repositories = new RepositoryStore(path);
    const workers = new WorkerCredentialStore(path);
    const settings = new SettingsStore(path);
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
      const origin = config.publicOrigin;
      const repository = repositories.ensure({
        provider: "github",
        owner: "owner",
        name: "repo",
        defaultBranch: "main",
      });
      const jobBody = { repositoryId: repository.id, title: "A", description: "", provider: "claude", workerId: null };
      const jobSchema = z.object({ job: z.object({ id: z.string().uuid() }) });

      const a = jobSchema.parse(
        await (await handle("createJob", request("POST", "/", { token, origin, body: jobBody }))).json(),
      ).job;
      const bResponse = await handle(
        "createJob",
        request("POST", "/", {
          token,
          origin,
          body: { ...jobBody, title: "B", dependsOn: [a.id] },
        }),
      );
      expect(bResponse.status).toBe(201);
      const b = jobSchema.parse(await bResponse.json()).job;

      const missing = await handle(
        "createJob",
        request("POST", "/", {
          token,
          origin,
          body: { ...jobBody, title: "C", dependsOn: [randomUUID()] },
        }),
      );
      expect(missing.status).toBe(404);
      expect(
        (
          await handle(
            "createJob",
            request("POST", "/", {
              token,
              origin,
              body: { ...jobBody, title: "C", dependsOn: ["nope"] },
            }),
          )
        ).status,
      ).toBe(400);

      const waitsFor = z.array(z.object({ id: z.string(), title: z.string(), state: z.string() }));
      const listed = z
        .object({ jobs: z.array(z.object({ id: z.string(), waitsFor })) })
        .parse(await (await handle("listJobs", request("GET", "/api/v1/jobs", { token }))).json());
      expect(listed.jobs.find((job) => job.id === b.id)?.waitsFor).toEqual([{ id: a.id, title: "A", state: "queued" }]);
      expect(listed.jobs.find((job) => job.id === a.id)?.waitsFor).toEqual([]);

      const single = z
        .object({ job: z.object({ waitsFor }) })
        .parse(await (await handle("getJob", request("GET", "/", { token }), { id: b.id })).json());
      expect(single.job.waitsFor).toHaveLength(1);

      const put = (id: string, body: unknown, options: { token?: string; origin?: string } = { token, origin }) =>
        handle("setJobDependencies", request("PUT", "/", { ...options, body }), { id });
      expect((await put(a.id, { dependsOn: [b.id] }, {})).status).toBe(401);
      expect((await put(a.id, { dependsOn: [b.id] }, { token, origin: "https://attacker.example" })).status).toBe(403);
      expect((await put(a.id, { dependsOn: [b.id] })).status).toBe(409);
      expect(await (await put(a.id, { dependsOn: [b.id] })).json()).toMatchObject({
        error: { code: "dependency_cycle" },
      });
      expect((await put(a.id, { dependsOn: [randomUUID()] })).status).toBe(404);
      expect((await put(randomUUID(), { dependsOn: [] })).status).toBe(404);
      expect((await put(a.id, { dependsOn: ["x"] })).status).toBe(400);
      expect((await put(a.id, { dependsOn: [], extra: true })).status).toBe(400);
      expect(await (await put(b.id, { dependsOn: [] })).json()).toEqual({ dependsOn: [] });

      setState(path, b.id, "working");
      expect(await (await put(b.id, { dependsOn: [a.id] })).json()).toMatchObject({
        error: { code: "dependencies_locked" },
      });
    } finally {
      workers.close();
      jobs.close();
    }
  }));
