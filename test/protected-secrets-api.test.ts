import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import type { AdminAction } from "../src/server/admin/types.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { openEnvironment } from "../src/storage/environment.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { RepositorySecretStore } from "../src/storage/repository-secrets.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const key = randomBytes(32);
const value = "cloudflare-token-value-0123456789";
const params = { provider: "github", owner: "acme", name: "app" };
const methods: Partial<Record<AdminAction, string>> = {
  listRepositorySecrets: "GET",
  setRepositorySecret: "PUT",
  createJob: "POST",
  setJobEnvironment: "PUT",
  listConnections: "GET",
  getJobQuestion: "GET",
};
const hosts = ["api.cloudflare.com"];

function fixture(allowed = true) {
  const dir = mkdtempSync(join(tmpdir(), "factory-protected-api-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path, { secretKey: key });
  const repositories = new RepositoryStore(path);
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);
  const repositorySecrets = new RepositorySecretStore(path, { secretKey: key });
  const repository = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const handle = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    repositorySecrets,
    connectionsAllowed: allowed,
    isIdempotencyConflict: () => false,
  });
  const call = async (
    action: AdminAction,
    body?: unknown,
    options: { headers?: Record<string, string>; params?: Record<string, string> } = {},
  ) => {
    const response = await handle(
      action,
      new Request("http://factory.test/api", {
        method: methods[action]!,
        headers: { "content-type": "application/json", origin: "http://factory.test", ...options.headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      options.params ?? params,
    );
    return { status: response.status, body: (await response.json()) as any };
  };

  return {
    path,
    call,
    repository,
    jobs,
    close() {
      for (const item of [jobs, repositorySecrets, settings, workers]) item.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a secret saved with hosts is listed as kept by the factory", async () => {
  const f = fixture();

  try {
    const saved = await f.call("setRepositorySecret", { name: "CLOUDFLARE_API_TOKEN", value, hosts });

    expect(saved.body).toEqual({
      names: ["CLOUDFLARE_API_TOKEN"],
      protections: { CLOUDFLARE_API_TOKEN: { hosts, inBody: false } },
    });
    expect((await f.call("listRepositorySecrets")).body).toEqual(saved.body);
    expect((await f.call("setRepositorySecret", { name: "CLOUDFLARE_API_TOKEN", value })).body.protections).toEqual(
      saved.body.protections,
    );
    expect(
      (await f.call("setRepositorySecret", { name: "CLOUDFLARE_API_TOKEN", value, hosts: null })).body.protections,
    ).toEqual({});
    const short = await f.call("setRepositorySecret", { name: "PIN", value: "1234", hosts });
    expect(short).toMatchObject({ status: 400, body: { error: { code: "protection_too_short" } } });
    expect((await f.call("listConnections", undefined, { params: {} })).body.allowed).toBe(true);
  } finally {
    f.close();
  }
});

test("without sign-in and an agent user, keeping a value in the factory is refused", async () => {
  const f = fixture(false);

  try {
    const job = {
      repositoryId: f.repository.id,
      title: "T",
      description: "",
      provider: "claude",
      workerId: null,
      environment: [{ name: "API_TOKEN", value, hosts }],
    };
    for (const answer of [
      await f.call("setRepositorySecret", { name: "CLOUDFLARE_API_TOKEN", value, hosts }),
      await f.call("createJob", job, { headers: { "idempotency-key": randomUUID() } }),
    ]) {
      expect(answer).toMatchObject({
        status: 409,
        body: {
          error: {
            code: "protection_unavailable",
            message: "Keeping a secret in the factory needs sign-in switched on and agents running as their own user",
          },
        },
      });
    }
    expect((await f.call("setRepositorySecret", { name: "CLOUDFLARE_API_TOKEN", value })).status).toBe(200);
  } finally {
    f.close();
  }
});

test("a job's variables keep where they may be sent", async () => {
  const f = fixture();

  try {
    const created = await f.call(
      "createJob",
      {
        repositoryId: f.repository.id,
        title: "T",
        description: "",
        provider: "claude",
        workerId: null,
        environment: [{ name: "API_TOKEN", value, hosts, inBody: true }],
      },
      { headers: { "idempotency-key": randomUUID() } },
    );
    const db = openDatabase(f.path);

    expect(openEnvironment(db, key, created.body.job.id)[0]!.protection).toEqual({ hosts, inBody: true });
    db.close();
  } finally {
    f.close();
  }
});

test("a question says who holds the secrets it asks for that are already saved", async () => {
  const f = fixture();

  try {
    await f.call("setRepositorySecret", { name: "KEPT_KEY", value, hosts });
    await f.call("setRepositorySecret", { name: "GIVEN_KEY", value });
    const workers = new WorkerCredentialStore(f.path);
    const claims = new ClaimStore(f.path, { secretKey: key });
    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const job = f.jobs.create({
      repositoryId: f.repository.id,
      title: "T",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    const lease = claims.claimForCredential(credential, randomUUID())!;
    const reference = { attemptId: lease.attemptId, generation: lease.generation };
    claims.reportForCredential(credential, reference, "working");
    claims.reportForCredential(
      credential,
      reference,
      "waiting",
      undefined,
      {},
      "Which keys?",
      undefined,
      undefined,
      undefined,
      undefined,
      ["KEPT_KEY", "GIVEN_KEY", "NEW_KEY"],
    );

    const answer = await f.call("getJobQuestion", undefined, { params: { id: job.id } });

    expect(answer.body.question.saved).toEqual({ KEPT_KEY: { hosts, inBody: false }, GIVEN_KEY: null });
    claims.close();
    workers.close();
  } finally {
    f.close();
  }
});
