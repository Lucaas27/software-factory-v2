import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { z } from "zod";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthProviders } from "../src/auth/providers.ts";
import { GitHubRepositoryReader, type ScmIssuePage, ScmReadError } from "../src/scm/index.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuthHttp } from "../src/server/auth/http.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { IdempotencyConflictError, JobNotFoundError, JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SessionStore } from "../src/storage/sessions.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const base = {
  repositoryId: "repo-one",
  title: "Job",
  description: "",
  provider: "claude" as const,
  workerId: null,
};

async function withDatabase(run: (path: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-issue-import-"));

  try {
    await run(join(dir, "factory.sqlite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a held job is queued but never claimed until it is released", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);
    const claims = new ClaimStore(path);
    const workers = new WorkerCredentialStore(path);

    try {
      const { credential } = workers.redeemEnrollment(
        workers.issueEnrollment({ name: "worker", providers: ["claude"] }).token,
      );
      const held = jobs.create({ ...base, title: "Held", held: true }).job;

      expect(held.state).toBe("queued");
      expect([...jobs.heldIds([held.id])]).toEqual([held.id]);
      expect(claims.claimForCredential(credential, randomUUID(), ["claude"])).toBeNull();

      expect(jobs.release(held.id)).toBe(true);
      expect(jobs.release(held.id)).toBe(false);
      expect(jobs.heldIds([held.id]).size).toBe(0);
      expect(() => jobs.release(randomUUID())).toThrow(JobNotFoundError);
      expect(claims.claimForCredential(credential, randomUUID(), ["claude"])?.job.id).toBe(held.id);
    } finally {
      claims.close();
      workers.close();
      jobs.close();
    }
  }));

test("listing jobs can be limited to one repository, across pages", () =>
  withDatabase((path) => {
    const jobs = new JobStore(path);

    try {
      for (let index = 0; index < 5; index += 1) {
        jobs.create({ ...base, title: `One ${index}`, repositoryId: "repo-one" });
        jobs.create({ ...base, title: `Two ${index}`, repositoryId: "repo-two" });
      }

      const first = jobs.list({ repositoryId: "repo-one", limit: 3 });
      const second = jobs.list({ repositoryId: "repo-one", limit: 3, cursor: first.nextCursor! });

      expect(first.jobs).toHaveLength(3);
      expect(second.jobs).toHaveLength(2);
      expect(second.nextCursor).toBeNull();
      expect([...first.jobs, ...second.jobs].every((job) => job.repositoryId === "repo-one")).toBe(true);
      expect(jobs.list({ limit: 100 }).jobs).toHaveLength(10);
      expect(jobs.list({ repositoryId: "none" }).jobs).toEqual([]);
    } finally {
      jobs.close();
    }
  }));

test("a repository can be hidden and shown again without losing it", () =>
  withDatabase((path) => {
    const repositories = new RepositoryStore(path);

    try {
      const repository = repositories.ensure({
        provider: "github",
        owner: "owner",
        name: "repo",
        defaultBranch: "main",
      });

      expect(repository.enabled).toBe(true);
      expect(repositories.setEnabled(repository.id, false).enabled).toBe(false);
      expect(repositories.get(repository.id)?.enabled).toBe(false);
      expect(repositories.listPage().repositories[0]?.enabled).toBe(false);
      expect(
        repositories.ensure({ provider: "github", owner: "owner", name: "repo", defaultBranch: "main" }).enabled,
      ).toBe(false);
      expect(repositories.setEnabled(repository.id, true).enabled).toBe(true);
      expect(repositories.find({ provider: "github", owner: "OWNER", name: "Repo", defaultBranch: "main" })?.id).toBe(
        repository.id,
      );
      expect(
        repositories.find({ provider: "github", owner: "owner", name: "other", defaultBranch: "main" }),
      ).toBeNull();
      expect(() => repositories.setEnabled(randomUUID(), true)).toThrow();
    } finally {
      repositories.close();
    }
  }));

function issue(number: number, overrides: Record<string, unknown> = {}) {
  return {
    number,
    title: `Issue ${number}`,
    body: number === 3 ? null : `Body ${number}`,
    html_url: `https://github.com/owner/repo/issues/${number}`,
    ...overrides,
  };
}

function reader(items: unknown[], headers: Record<string, string> = {}) {
  const requests: string[] = [];
  const fetcher = (async (input: URL | string) => {
    requests.push(String(input));

    return new Response(JSON.stringify(items), { status: 200, headers });
  }) as typeof fetch;

  return { requests, reader: new GitHubRepositoryReader({ token: "github_pat_test", fetcher }) };
}

test("the GitHub reader returns open issues without pull requests and flags a longer list", async () => {
  const { reader: github, requests } = reader(
    [issue(1), issue(2, { pull_request: { url: "https://api.github.com/x" } }), issue(3)],
    { link: '<https://api.github.com/next>; rel="next"' },
  );
  const page = await github.listOpenIssues("owner", "repo");

  expect(page.issues).toEqual([
    { number: 1, title: "Issue 1", body: "Body 1", url: "https://github.com/owner/repo/issues/1" },
    { number: 3, title: "Issue 3", body: "", url: "https://github.com/owner/repo/issues/3" },
  ]);
  expect(page.truncated).toBe(true);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("/repos/owner/repo/issues?state=open");
});

test("the GitHub reader refuses a link that points somewhere else, and bad input", async () => {
  await expect(
    reader(
      [issue(1, { html_url: "https://github.com/other/repo/issues/1" })].map((item) => item),
    ).reader.listOpenIssues("owner", "repo"),
  ).rejects.toBeInstanceOf(ScmReadError);
  await expect(reader([{ number: "1" }]).reader.listOpenIssues("owner", "repo")).rejects.toBeInstanceOf(ScmReadError);
  await expect(reader([]).reader.listOpenIssues("../x", "repo")).rejects.toBeInstanceOf(ScmReadError);
  expect((await reader([]).reader.listOpenIssues("owner", "repo")).truncated).toBe(false);
});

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

  return new Request(`https://factory.example${path}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

test("the API lists a repository's open issues, imports the chosen ones as held jobs, and never twice", () =>
  withDatabase(async (path) => {
    const sessions = new SessionStore(path);
    const jobs = new JobStore(path);
    const repositories = new RepositoryStore(path);
    const workers = new WorkerCredentialStore(path);
    const settings = new SettingsStore(path);
    const auth = new AuthHttp(config, new AuthProviders(config, sessions), sessions);
    let reads = 0;
    const page: ScmIssuePage = {
      issues: [1, 2, 3].map((number) => ({
        number,
        title: `Issue ${number}`,
        body: `Body ${number}`,
        url: `https://github.com/owner/repo/issues/${number}`,
      })),
      truncated: false,
    };
    const dependencies = {
      auth,
      jobs,
      repositories,
      workers,
      settings,
      isIdempotencyConflict: (error: unknown) => error instanceof IdempotencyConflictError,
    };
    const handle = createAdminApi({
      ...dependencies,
      githubIssues: {
        listOpenIssues: async () => {
          reads += 1;
          return page;
        },
      },
    });
    const withoutToken = createAdminApi(dependencies);

    try {
      const token = sessions.createForVerifiedIdentity(config, { provider: "github", subject: "12345" }).token;
      const origin = config.publicOrigin;
      const params = { provider: "github" as const, owner: "owner", name: "repo" };
      const repository = repositories.ensure({ ...params, defaultBranch: "main" });
      const bitbucket = repositories.ensure({
        provider: "bitbucket",
        owner: "owner",
        name: "repo",
        defaultBranch: "main",
      });
      const list = () => handle("listRepositoryIssues", request("GET", "/", { token }), params);
      const post = (body: unknown, options: { token?: string; origin?: string } = { token, origin }) =>
        handle("importRepositoryIssues", request("POST", "/", { ...options, body }), params);

      expect((await handle("listRepositoryIssues", request("GET", "/"), params)).status).toBe(401);
      expect(
        (await post({ issues: [1], provider: "claude" }, { token, origin: "https://attacker.example" })).status,
      ).toBe(403);
      expect((await withoutToken("listRepositoryIssues", request("GET", "/", { token }), params)).status).toBe(409);
      expect(
        await (await withoutToken("listRepositoryIssues", request("GET", "/", { token }), params)).json(),
      ).toMatchObject({ error: { code: "github_not_configured" } });
      expect(
        (
          await handle("listRepositoryIssues", request("GET", "/", { token }), {
            provider: "github",
            owner: "owner",
            name: "unknown",
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await handle("listRepositoryIssues", request("GET", "/", { token }), {
            provider: "bitbucket",
            owner: "owner",
            name: "repo",
          })
        ).status,
      ).toBe(409);
      expect(bitbucket.provider).toBe("bitbucket");

      const before = z
        .object({ issues: z.array(z.object({ number: z.number(), jobId: z.string().nullable() })) })
        .parse(await (await list()).json());
      expect(before.issues.map((entry) => entry.jobId)).toEqual([null, null, null]);

      expect((await post({ issues: [], provider: "claude" })).status).toBe(400);
      expect((await post({ issues: [1, 1], provider: "claude" })).status).toBe(400);
      expect((await post({ issues: [1], provider: "nobody" })).status).toBe(400);
      expect((await post({ issues: [99], provider: "claude" })).status).toBe(404);
      expect(jobs.list().jobs).toHaveLength(0);

      const imported = await post({ issues: [1, 2], provider: "codex", changeType: "fix" });
      const result = z
        .object({
          imported: z.array(z.object({ issue: z.number(), jobId: z.string() })),
          skipped: z.array(z.unknown()),
        })
        .parse(await imported.json());
      expect(imported.status).toBe(201);
      expect(result.imported.map((entry) => entry.issue)).toEqual([1, 2]);
      expect(result.skipped).toEqual([]);

      const created = jobs.get(result.imported[0]!.jobId)!;
      expect(created).toMatchObject({
        repositoryId: repository.id,
        title: "Issue 1",
        provider: "codex",
        changeType: "fix",
        state: "queued",
      });
      expect(created.description).toContain("https://github.com/owner/repo/issues/1");
      expect(created.description).toContain("Body 1");
      expect(jobs.heldIds(result.imported.map((entry) => entry.jobId)).size).toBe(2);

      const repeat = await post({ issues: [1, 3], provider: "claude" });
      const again = z
        .object({
          imported: z.array(z.object({ issue: z.number() })),
          skipped: z.array(z.object({ issue: z.number(), jobId: z.string() })),
        })
        .parse(await repeat.json());
      expect(again.imported.map((entry) => entry.issue)).toEqual([3]);
      expect(again.skipped).toEqual([{ issue: 1, jobId: result.imported[0]!.jobId }]);
      expect(jobs.list().jobs).toHaveLength(3);

      const after = z
        .object({ issues: z.array(z.object({ number: z.number(), jobId: z.string().nullable() })) })
        .parse(await (await list()).json());
      expect(after.issues.every((entry) => entry.jobId !== null)).toBe(true);
      expect(reads).toBeGreaterThan(0);

      const listed = z
        .object({ jobs: z.array(z.object({ id: z.string(), held: z.boolean() })) })
        .parse(await (await handle("listJobs", request("GET", "/", { token }))).json());
      expect(listed.jobs.every((job) => job.held)).toBe(true);
      expect((await handle("listJobs", request("GET", "/?repositoryId=nope", { token }))).status).toBe(400);
      const filtered = z
        .object({ jobs: z.array(z.object({ id: z.string() })) })
        .parse(await (await handle("listJobs", request("GET", `/?repositoryId=${repository.id}`, { token }))).json());
      expect(filtered.jobs).toHaveLength(3);
      expect(
        z
          .object({ jobs: z.array(z.unknown()) })
          .parse(await (await handle("listJobs", request("GET", `/?repositoryId=${bitbucket.id}`, { token }))).json())
          .jobs,
      ).toHaveLength(0);

      const id = result.imported[0]!.jobId;
      expect((await handle("releaseJob", request("POST", "/", { token }), { id })).status).toBe(403);
      expect(await (await handle("releaseJob", request("POST", "/", { token, origin }), { id })).json()).toEqual({
        released: true,
      });
      expect(await (await handle("releaseJob", request("POST", "/", { token, origin }), { id })).json()).toEqual({
        released: false,
      });
      expect((await handle("releaseJob", request("POST", "/", { token, origin }), { id: randomUUID() })).status).toBe(
        404,
      );
      const single = z
        .object({ job: z.object({ held: z.boolean() }) })
        .parse(await (await handle("getJob", request("GET", "/", { token }), { id })).json());
      expect(single.job.held).toBe(false);

      const hidden = await handle(
        "putRepository",
        request("PUT", "/", {
          token,
          origin,
          body: { defaultBranch: "main", enabled: false },
        }),
        params,
      );
      expect(await hidden.json()).toMatchObject({ repository: { enabled: false } });
      expect(repositories.get(repository.id)?.enabled).toBe(false);
    } finally {
      workers.close();
      jobs.close();
    }
  }));
