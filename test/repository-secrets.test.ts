import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { jobEnvironmentInput } from "../src/secrets/env.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { createWorkerApi } from "../src/server/workers/api.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { openDatabase } from "../src/storage/database.ts";
import { openEnvironment } from "../src/storage/environment.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { RepositorySecretStore, SecretLimitError } from "../src/storage/repository-secrets.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const key = randomBytes(32);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "factory-secrets-"));
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const jobs = new JobStore(path, { secretKey: key });
  const workers = new WorkerCredentialStore(path);
  const secrets = new RepositorySecretStore(path, { secretKey: key });
  const repository = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: ["claude"] }).token);

  return {
    path,
    repositories,
    jobs,
    secrets,
    repository,
    credential,
    job: (environment: { name: string; value: string }[] = []) =>
      jobs.createIdempotent(
        { repositoryId: repository.id, title: "Job", description: "", provider: "claude", workerId: null },
        randomUUID(),
        environment,
      ).job,
    close() {
      secrets.close();
      jobs.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("repository secrets are sealed, listed by name only, replaced and removed", () => {
  const f = fixture();

  try {
    expect(f.secrets.set(f.repository.id, "API_KEY", "first-value")).toEqual(["API_KEY"]);
    f.secrets.set(f.repository.id, "API_KEY", "second-value");
    expect(f.secrets.names(f.repository.id)).toEqual(["API_KEY"]);

    const db = new DatabaseSync(f.path);
    expect(JSON.stringify(db.prepare("SELECT * FROM repository_secrets").all())).not.toContain("second-value");
    db.close();

    expect(f.secrets.remove(f.repository.id, "API_KEY")).toEqual([]);
  } finally {
    f.close();
  }
});

test("names the factory uses are refused, and a repository holds at most twenty", () => {
  const f = fixture();

  try {
    for (const name of ["PATH", "GITHUB_TOKEN", "FACTORY_X", "lower"]) {
      expect(() => f.secrets.set(f.repository.id, name, "value")).toThrow();
    }
    for (let index = 0; index < 20; index++) f.secrets.set(f.repository.id, `KEY_${index}`, "value");
    expect(() => f.secrets.set(f.repository.id, "ONE_MORE", "value")).toThrow(SecretLimitError);
    // Replacing one of them is still possible.
    expect(f.secrets.set(f.repository.id, "KEY_0", "new")).toHaveLength(20);
  } finally {
    f.close();
  }
});

test("every job of the repository gets them, its own variables win, and notes never show them", () => {
  const f = fixture();

  try {
    f.secrets.set(f.repository.id, "API_KEY", "repository-value");
    f.secrets.set(f.repository.id, "DB_URL", "database-value");
    const job = f.job([{ name: "API_KEY", value: "job-value" }]);
    const claims = new ClaimStore(f.path, { secretKey: key });
    const lease = claims.claimForCredential(f.credential, randomUUID(), ["claude"])!;

    expect(lease.environment).toEqual({ API_KEY: "job-value", DB_URL: "database-value" });
    // A job variable that replaces a secret is the job's own value, not the repository's secret.
    expect(lease.secretNames).toEqual(["DB_URL"]);

    claims.reportForCredential(
      f.credential,
      { attemptId: lease.attemptId, generation: lease.generation },
      "working",
      undefined,
      { worker: [], agent: ["the url is database-value"] },
    );
    expect(JSON.stringify(f.jobs.notes(job.id))).not.toContain("database-value");
  } finally {
    f.close();
  }
});

test("removing a repository removes its secrets", () => {
  const f = fixture();

  try {
    f.secrets.set(f.repository.id, "API_KEY", "value");
    f.repositories.remove(f.repository.id);
    expect(f.secrets.names(f.repository.id)).toEqual([]);
  } finally {
    f.close();
  }
});

test("the API sets and removes secrets, and only ever answers with names", async () => {
  const f = fixture();
  const workers = new WorkerCredentialStore(f.path);
  const logged: string[] = [];
  const handle = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs: f.jobs,
    repositories: f.repositories,
    repositorySecrets: f.secrets,
    workers,
    settings: new SettingsStore(f.path),
    audit: {
      record: (entry) => logged.push(entry.summary),
      timeline: () => [],
      page: () => ({ entries: [] }) as never,
    },
    isIdempotencyConflict: () => false,
  });
  const params = { provider: "github", owner: "acme", name: "app" };
  const call = async (
    action: "listRepositorySecrets" | "setRepositorySecret" | "removeRepositorySecret",
    body?: object,
    secret?: string,
  ) => {
    const method = action === "listRepositorySecrets" ? "GET" : action === "setRepositorySecret" ? "PUT" : "DELETE";
    const response = await handle(
      action,
      new Request("https://factory.example/", {
        method,
        ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
      }),
      { ...params, ...(secret ? { secret } : {}) },
    );

    return { status: response.status, text: await response.text() };
  };

  try {
    const added = await call("setRepositorySecret", { name: "API_KEY", value: "a-real-value" });
    expect(added.status).toBe(200);
    expect(JSON.parse(added.text)).toEqual({ names: ["API_KEY"], protections: {} });
    expect((await call("setRepositorySecret", { name: "PATH", value: "x" })).status).toBe(400);
    expect(JSON.parse((await call("listRepositorySecrets")).text)).toEqual({ names: ["API_KEY"], protections: {} });
    expect(JSON.parse((await call("removeRepositorySecret", undefined, "API_KEY")).text)).toEqual({
      names: [],
      protections: {},
    });
    expect(logged.join(" ")).toContain("API_KEY");
    expect(logged.join(" ")).not.toContain("a-real-value");
  } finally {
    f.close();
  }
});

test("a person answers a request for variables; they are saved for the repository and sent to the waiting agent", async () => {
  const f = fixture();
  const workers = new WorkerCredentialStore(f.path);
  const claims = new ClaimStore(f.path, { secretKey: key });
  const worker = createWorkerApi({ claims });
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs: f.jobs,
    repositories: f.repositories,
    repositorySecrets: f.secrets,
    workers,
    settings: new SettingsStore(f.path),
    isIdempotencyConflict: () => false,
  });

  try {
    const job = f.job();
    const lease = claims.claimForCredential(f.credential, randomUUID(), ["claude"])!;
    const post = async (action: "heartbeat" | "report", body: object) => {
      const response = await worker(
        action,
        new Request("https://f.example", {
          method: "POST",
          headers: { authorization: `Bearer ${f.credential}`, "content-type": "application/json" },
          body: JSON.stringify({ attemptId: lease.attemptId, generation: lease.generation, ...body }),
        }),
      );
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const answer = async (body: object) => {
      const response = await admin(
        "answerJobQuestion",
        new Request("https://factory.example/", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        { id: job.id },
      );
      return response.status;
    };

    await post("report", { state: "working" });
    expect((await post("report", { state: "working", secretRequest: ["API_KEY"] })).status).toBe(400);
    const asked = { state: "waiting", question: "I need keys", secretRequest: ["API_KEY", "OTHER_KEY"] };
    expect((await post("report", asked)).status).toBe(200);
    expect(f.jobs.question(job.id)?.secrets).toEqual(["API_KEY", "OTHER_KEY"]);

    // A name that was not asked for is refused, and nothing is saved.
    expect(await answer({ secrets: [{ name: "SNEAKY", value: "a-value-here" }] })).toBe(400);
    expect(f.secrets.names(f.repository.id)).toEqual([]);

    expect(await answer({ secrets: [{ name: "API_KEY", value: "a-real-value" }], answer: "Test key." })).toBe(200);
    expect(f.secrets.names(f.repository.id)).toEqual(["API_KEY"]);
    const said = f.jobs.question(job.id)!.answer!;
    expect(said).toContain("API_KEY");
    expect(said).toContain("Not added: OTHER_KEY");
    expect(said).toContain("Test key.");
    expect(said).not.toContain("a-real-value");

    const beat = await post("heartbeat", {});
    expect(beat.body).toMatchObject({
      answer: said,
      environment: { API_KEY: "a-real-value" },
      secretNames: ["API_KEY"],
    });
    expect(await answer({ secrets: [{ name: "OTHER_KEY", value: "too-late-now" }] })).toBe(409);
    expect(f.secrets.names(f.repository.id)).toEqual(["API_KEY"]);
  } finally {
    workers.close();
    claims.close();
    f.close();
  }
});

const kept = { hosts: ["api.cloudflare.com"], inBody: false };

test("saving a new value keeps a secret protected unless told otherwise", () => {
  const f = fixture();

  try {
    f.secrets.set(f.repository.id, "CLOUDFLARE_API_TOKEN", "a".repeat(40), kept);
    f.secrets.set(f.repository.id, "CLOUDFLARE_API_TOKEN", "b".repeat(40));
    expect(f.secrets.protections(f.repository.id)).toEqual({ CLOUDFLARE_API_TOKEN: kept });
    f.secrets.set(f.repository.id, "CLOUDFLARE_API_TOKEN", "c".repeat(40), null);
    expect(f.secrets.protections(f.repository.id)).toEqual({});
  } finally {
    f.close();
  }
});

test("a value too short to protect is refused, also when the secret is already protected", () => {
  const f = fixture();

  try {
    expect(() => f.secrets.set(f.repository.id, "PIN", "1234", kept)).toThrow(/at least 8/);
    f.secrets.set(f.repository.id, "PIN", "12345678", kept);
    expect(() => f.secrets.set(f.repository.id, "PIN", "1234")).toThrow(/at least 8/);
  } finally {
    f.close();
  }
});

test("a job's own variable replaces a protected repository secret, protection and all", () => {
  const f = fixture();

  try {
    f.secrets.set(f.repository.id, "TOKEN", "repository-value-0123", kept);
    f.secrets.set(f.repository.id, "OTHER", "other-value-0123456", kept);
    const job = f.job([{ name: "TOKEN", value: "job-value-123" }]);
    const db = openDatabase(f.path);

    expect(openEnvironment(db, key, job.id)).toEqual([
      { name: "OTHER", value: "other-value-0123456", protection: kept, fromRepository: true },
      { name: "TOKEN", value: "job-value-123", protection: null, fromRepository: false },
    ]);
    db.close();
  } finally {
    f.close();
  }
});

test("a value that would be its own stand-in cannot be kept", () => {
  const f = fixture();

  try {
    expect(() => f.secrets.set(f.repository.id, "PASSWORD", "secret_!@#$%^&*", kept)).toThrow(/at least 8/);
    expect(jobEnvironmentInput.safeParse([{ name: "P", value: "Pa-$$$$$$$$$$", hosts: kept.hosts }]).success).toBe(
      false,
    );
  } finally {
    f.close();
  }
});
