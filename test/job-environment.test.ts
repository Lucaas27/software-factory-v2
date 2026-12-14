import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { open, parseSecretKey, SecretKeyError, seal } from "../src/secrets/crypto.ts";
import { jobEnvironmentInput, maskSecrets } from "../src/secrets/env.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { IdempotencyConflictError, JobStore, SecretsNotConfiguredError } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const key = randomBytes(32);
const jobInput = {
  repositoryId: "github:owner/repo",
  title: "Job",
  description: "",
  provider: "claude" as const,
  workerId: null,
};

function withDatabase<T>(run: (path: string) => T): T {
  const dir = mkdtempSync(join(process.cwd(), ".factory-env-"));

  try {
    return run(join(dir, "factory.sqlite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("sealed values round trip only with the same key and context", () => {
  const sealed = seal(key, "s3cret-value", "job:NAME");

  expect(sealed).not.toContain("s3cret-value");
  expect(open(key, sealed, "job:NAME")).toBe("s3cret-value");
  expect(() => open(key, sealed, "job:OTHER")).toThrow(SecretKeyError);
  expect(() => open(randomBytes(32), sealed, "job:NAME")).toThrow(SecretKeyError);
  expect(parseSecretKey(undefined)).toBeUndefined();
  expect(() => parseSecretKey("short")).toThrow(SecretKeyError);
  expect(parseSecretKey(key.toString("base64url"))?.equals(key)).toBe(true);
});

test("names are validated and reserved names are refused", () => {
  expect(jobEnvironmentInput.safeParse([{ name: "API_TOKEN", value: "x" }]).success).toBe(true);
  expect(jobEnvironmentInput.safeParse([{ name: "api_token", value: "x" }]).success).toBe(false);
  expect(jobEnvironmentInput.safeParse([{ name: "PATH", value: "x" }]).success).toBe(false);
  expect(jobEnvironmentInput.safeParse([{ name: "GIT_ASKPASS", value: "x" }]).success).toBe(false);
  expect(jobEnvironmentInput.safeParse([{ name: "FACTORY_PUSH_TOKEN", value: "x" }]).success).toBe(false);
  expect(
    jobEnvironmentInput.safeParse([
      { name: "A", value: "x" },
      { name: "A", value: "y" },
    ]).success,
  ).toBe(false);
  expect(maskSecrets("token abc12345 end", ["abc12345", "ab"])).toBe("token •••• end");
});

test("jobs store sealed variables, show names only, and enforce idempotency", () => {
  withDatabase((path) => {
    const store = new JobStore(path, { secretKey: key });
    const requestId = randomUUID();

    try {
      const first = store.createIdempotent(jobInput, requestId, [{ name: "API_TOKEN", value: "one" }]);

      expect(store.environmentNames(first.job.id)).toEqual(["API_TOKEN"]);
      expect(store.createIdempotent(jobInput, requestId, [{ name: "API_TOKEN", value: "one" }]).created).toBe(false);
      expect(() => store.createIdempotent(jobInput, requestId, [{ name: "API_TOKEN", value: "two" }])).toThrow(
        IdempotencyConflictError,
      );
      expect(store.setEnvironment(first.job.id, [{ name: "OTHER", value: "v" }])).toEqual(["OTHER"]);
      expect(store.setEnvironment(first.job.id, [])).toEqual([]);
    } finally {
      store.close();
    }
  });
});

test("variables need a configured key", () => {
  withDatabase((path) => {
    const store = new JobStore(path);

    try {
      expect(() => store.createIdempotent(jobInput, randomUUID(), [{ name: "A", value: "v" }])).toThrow(
        SecretsNotConfiguredError,
      );
    } finally {
      store.close();
    }
  });
});

test("claims return decrypted variables and skip such jobs when no key is configured", () => {
  withDatabase((path) => {
    const jobs = new JobStore(path, { secretKey: key });
    const workers = new WorkerCredentialStore(path);

    try {
      const { credential } = workers.redeemEnrollment(
        workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
      );
      jobs.createIdempotent(jobInput, randomUUID(), [{ name: "API_TOKEN", value: "plain" }]);

      const withoutKey = new ClaimStore(path);
      expect(withoutKey.claimForCredential(credential, randomUUID(), ["claude"])).toBeNull();
      withoutKey.close?.();

      const withKey = new ClaimStore(path, { secretKey: key });
      const lease = withKey.claimForCredential(credential, randomUUID(), ["claude"]);

      expect(lease?.environment).toEqual({ API_TOKEN: "plain" });
      withKey.close?.();
    } finally {
      jobs.close();
    }
  });
});

test("a job variable can be kept by the factory, and a replay with another destination conflicts", () => {
  withDatabase((path) => {
    const store = new JobStore(path, { secretKey: key });
    const app = new RepositoryStore(path).ensure({
      provider: "github",
      owner: "acme",
      name: "app",
      defaultBranch: "main",
    });
    const input = { repositoryId: app.id, title: "T", description: "", provider: "claude" as const, workerId: null };
    const requestId = randomUUID();
    const entry = { name: "API_TOKEN", value: "long-enough-value", hosts: ["api.example.com"] };
    const job = store.createIdempotent(input, requestId, jobEnvironmentInput.parse([entry])).job;
    const db = new DatabaseSync(path);

    expect(db.prepare("SELECT hosts, in_body FROM job_environment WHERE job_id = ?").get(job.id)).toEqual({
      hosts: '["api.example.com"]',
      in_body: 0,
    });
    db.close();
    expect(() =>
      store.createIdempotent(input, requestId, jobEnvironmentInput.parse([{ ...entry, hosts: ["x.example.com"] }])),
    ).toThrow(IdempotencyConflictError);
    expect(jobEnvironmentInput.safeParse([{ ...entry, value: "short" }]).success).toBe(false);
    store.close();
  });
});
