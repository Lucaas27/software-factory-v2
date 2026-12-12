import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { parseAuthConfig } from "../src/auth/config.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { currentVersion } from "../src/storage/migrations/index.ts";
import { SESSION_IDLE_MS, SESSION_MAX_MS, SessionStore } from "../src/storage/sessions.ts";

const config = parseAuthConfig({
  publicOrigin: "https://factory.example",
  sessionSecret: randomBytes(32).toString("base64url"),
  github: {
    clientId: "github-client",
    clientSecret: "github-secret",
    allowedUserId: "12345",
  },
  oidc: {
    issuer: "https://identity.example/realm",
    clientId: "oidc-client",
    clientSecret: "oidc-secret",
    allowedSubject: "owner-subject",
  },
});

test("sessions persist as hashes, expire and can be revoked", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-sessions-"));
  const path = join(dir, "factory.sqlite");
  let now = 1_800_000_000_000;
  const clock = () => now;
  const identity = { provider: "github", subject: "12345" };
  let store = new SessionStore(path, clock);

  try {
    expect(() => store.createForVerifiedIdentity(config, { ...identity, subject: "999" })).toThrow();

    const first = store.createForVerifiedIdentity(config, identity);
    const second = store.createForVerifiedIdentity(config, identity);
    expect(first.token).not.toBe(second.token);
    expect(first.expiresAt).toBe(now + SESSION_MAX_MS);

    const inspector = new DatabaseSync(path);

    try {
      const rows = inspector.prepare("SELECT token_hash FROM auth_sessions").all();
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.token_hash)).not.toContain(first.token);
    } finally {
      inspector.close();
    }

    store.close();
    store = new SessionStore(path, clock);
    expect(store.authenticate(config, first.token)).toEqual(identity);
    expect(store.authenticate(config, "invalid-token")).toBeNull();
    expect(store.revoke(first.token)).toBe(true);
    expect(store.revoke(first.token)).toBe(false);
    expect(store.authenticate(config, first.token)).toBeNull();

    now = second.expiresAt;
    expect(store.authenticate(config, second.token)).toBeNull();
    expect(store.revoke(second.token)).toBe(false);

    const expired = store.createForVerifiedIdentity(config, identity);
    now = expired.expiresAt;
    expect(store.pruneExpired()).toBe(1);
    expect(store.authenticate(config, expired.token)).toBeNull();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const DAY = 24 * 60 * 60 * 1000;
const owner = { provider: "github", subject: "12345" };

test("a session ends after seven days without use", () => {
  let now = 1_800_000_000_000;
  const store = new SessionStore(":memory:", () => now);

  try {
    const idle = store.createForVerifiedIdentity(config, owner);
    now += SESSION_IDLE_MS;
    expect(store.authenticate(config, idle.token)).toBeNull();
  } finally {
    store.close();
  }
});

test("using a session keeps it alive, but never beyond thirty days", () => {
  const start = 1_800_000_000_000;
  let now = start;
  const store = new SessionStore(":memory:", () => now);

  try {
    expect(SESSION_IDLE_MS).toBe(7 * DAY);
    expect(SESSION_MAX_MS).toBe(30 * DAY);
    const used = store.createForVerifiedIdentity(config, owner);

    for (let day = 6; day < 30; day += 6) {
      now = start + day * DAY;
      expect(store.authenticate(config, used.token)).toEqual(owner);
      expect(store.pruneExpired()).toBe(0);
    }

    now = start + 30 * DAY - 1;
    expect(store.authenticate(config, used.token)).toEqual(owner);
    now = start + 30 * DAY;
    expect(store.authenticate(config, used.token)).toBeNull();
  } finally {
    store.close();
  }
});

test("sessions are invalidated when an identity is no longer allowed", () => {
  const store = new SessionStore(":memory:");

  try {
    const identity = { provider: "oidc", issuer: config.oidc!.issuer, subject: "owner-subject" };
    const session = store.createForVerifiedIdentity(config, identity);
    const changed = parseAuthConfig({ ...config, oidc: { ...config.oidc, allowedSubject: "new-owner" } });

    expect(store.authenticate(config, session.token)).toEqual(identity);
    expect(store.authenticate(changed, session.token)).toBeNull();
    expect(store.authenticate(config, session.token)).toBeNull();
  } finally {
    store.close();
  }
});

test("all sessions can be revoked when authentication settings change", () => {
  const store = new SessionStore(":memory:");

  try {
    const first = store.createForVerifiedIdentity(config, { provider: "github", subject: "12345" });
    const second = store.createForVerifiedIdentity(config, {
      provider: "oidc",
      issuer: config.oidc!.issuer,
      subject: "owner-subject",
    });

    expect(store.revokeAll()).toBe(2);
    expect(store.authenticate(config, first.token)).toBeNull();
    expect(store.authenticate(config, second.token)).toBeNull();
  } finally {
    store.close();
  }
});

test("configuration changes revoke all sessions even if the old settings are restored", () => {
  const store = new SessionStore(":memory:");

  try {
    const identity = { provider: "github", subject: "12345" };
    const first = store.createForVerifiedIdentity(config, identity);
    const second = store.createForVerifiedIdentity(config, identity);
    const rotated = parseAuthConfig({ ...config, sessionSecret: randomBytes(32).toString("base64url") });

    expect(store.authenticate(rotated, first.token)).toBeNull();
    expect(store.authenticate(config, second.token)).toBeNull();
    const third = store.createForVerifiedIdentity(config, identity);
    const changed = parseAuthConfig({
      ...config,
      github: { ...config.github, clientSecret: "replacement-secret" },
    });
    expect(store.authenticate(changed, third.token)).toBeNull();
    expect(store.authenticate(config, third.token)).toBeNull();
  } finally {
    store.close();
  }
});

test("version-one databases migrate without losing jobs", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-migration-"));
  const path = join(dir, "factory.sqlite");

  try {
    const original = new JobStore(path);
    const job = original.create({
      repositoryId: "github:owner/repo",
      title: "Existing job",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    original.close();

    const db = new DatabaseSync(path);

    try {
      db.exec(`
        DROP TABLE execution_settings;
        DROP TABLE manual_job_requests;
        DROP TABLE repositories;
        DROP TABLE auth_configuration;
        DROP TABLE worker_enrollments;
        DROP TABLE workers;
        DROP TABLE job_attempts;
        DROP TABLE auth_sessions;
        PRAGMA user_version = 1;
      `);
    } finally {
      db.close();
    }

    const sessions = new SessionStore(path);
    const reopened = new JobStore(path);

    try {
      expect(reopened.get(job.id)).toEqual(job);
      const session = sessions.createForVerifiedIdentity(config, { provider: "github", subject: "12345" });
      expect(sessions.authenticate(config, session.token)).toEqual({ provider: "github", subject: "12345" });
    } finally {
      reopened.close();
      sessions.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("version-two migration retains jobs and revokes sessions without a configuration fingerprint", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-v2-migration-"));
  const path = join(dir, "factory.sqlite");

  try {
    const jobs = new JobStore(path);
    const sessions = new SessionStore(path);
    const job = jobs.create({
      repositoryId: "github:owner/repo",
      title: "Existing job",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    const session = sessions.createForVerifiedIdentity(config, { provider: "github", subject: "12345" });
    jobs.close();
    sessions.close();

    const db = new DatabaseSync(path);

    try {
      db.exec(`
        DROP TABLE execution_settings;
        DROP TABLE manual_job_requests;
        DROP TABLE repositories;
        DROP TABLE auth_configuration;
        DROP TABLE worker_enrollments;
        DROP TABLE workers;
        DROP TABLE job_attempts;
        PRAGMA user_version = 2;
      `);
    } finally {
      db.close();
    }

    const migratedJobs = new JobStore(path);
    const migratedSessions = new SessionStore(path);

    try {
      expect(migratedJobs.get(job.id)).toEqual(job);
      expect(migratedSessions.authenticate(config, session.token)).toBeNull();
    } finally {
      migratedJobs.close();
      migratedSessions.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a newer database version is rejected without changing its data", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-future-db-"));
  const path = join(dir, "factory.sqlite");

  try {
    const db = new DatabaseSync(path);

    try {
      db.exec(`
        CREATE TABLE marker (value TEXT NOT NULL);
        INSERT INTO marker VALUES ('safe');
        PRAGMA user_version = ${currentVersion + 1};
      `);
    } finally {
      db.close();
    }

    expect(() => new SessionStore(path)).toThrow(`Unsupported database version: ${currentVersion + 1}`);
    const check = new DatabaseSync(path);

    try {
      expect(check.prepare("SELECT value FROM marker").get()).toMatchObject({ value: "safe" });
      expect(check.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: currentVersion + 1 });
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
