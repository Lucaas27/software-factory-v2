import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openDatabase } from "../src/storage/database.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { currentVersion, migrations } from "../src/storage/migrations/index.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { TokenStore } from "../src/storage/tokens.ts";

test("migrations are numbered consecutively from 1 with unique names", () => {
  expect(migrations.map((migration) => migration.version)).toEqual(migrations.map((_, index) => index + 1));
  expect(new Set(migrations.map((migration) => migration.name)).size).toBe(migrations.length);
});

test("a new database ends at the current version, and reopening it changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));

  try {
    const path = join(dir, "factory.sqlite");
    for (let round = 0; round < 2; round += 1) {
      const db = openDatabase(path);
      try {
        expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: currentVersion });
      } finally {
        db.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("version 68 to latest keeps the stored token rows exactly, and the two read tokens become allowed", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));

  try {
    const path = join(dir, "factory.sqlite");
    // A database as version 68 leaves it: the old stored_tokens CHECK, no watching tables, no address columns.
    const old = openDatabase(path);
    old.exec(`
      DROP TABLE stored_tokens;
      CREATE TABLE stored_tokens (
        name TEXT PRIMARY KEY CHECK (name IN (
          'claude_oauth', 'codex_api_key', 'copilot_token', 'github_account', 'github_read', 'github_publish',
          'bitbucket_publish', 'slack_bot', 'slack_app', 'cloudflare', 'expo', 'resend', 'app_store_connect_key',
          'app_store_connect_key_id', 'app_store_connect_issuer'
        )),
        sealed TEXT NOT NULL,
        hint TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO stored_tokens (name, sealed, hint, updated_at) VALUES
        ('slack_bot', 'sealed-one', '…abcd', 1766000000000),
        ('cloudflare', 'sealed-two', '…wxyz', 1766000123456);
      DROP TABLE production_uptime;
      DROP TABLE production_error_kinds;
      DROP TABLE production_watch_cursor;
      DROP TABLE usage_warnings;
      ALTER TABLE app_production DROP COLUMN api_url;
      ALTER TABLE app_production DROP COLUMN web_url;
      ALTER TABLE app_production DROP COLUMN database_id;
      PRAGMA user_version = 68;
    `);
    expect(() => old.exec("INSERT INTO stored_tokens VALUES ('cloudflare_read', 'x', 'y', 1)")).toThrow();
    old.close();

    const upgraded = openDatabase(path);
    try {
      expect(upgraded.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: currentVersion });
      expect(upgraded.prepare("SELECT name, sealed, hint, updated_at FROM stored_tokens ORDER BY name").all()).toEqual([
        { name: "cloudflare", sealed: "sealed-two", hint: "…wxyz", updated_at: 1766000123456 },
        { name: "slack_bot", sealed: "sealed-one", hint: "…abcd", updated_at: 1766000000000 },
      ]);
      upgraded.exec("INSERT INTO stored_tokens VALUES ('cloudflare_read', 'x', 'y', 1), ('expo_read', 'x', 'y', 1)");
      expect(upgraded.prepare("SELECT count(*) AS n FROM stored_tokens").get()).toMatchObject({ n: 4 });
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("version 79 to latest takes Bitbucket repositories out and leaves GitHub ones as they were", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrations-bitbucket-"));
  const path = join(dir, "factory.sqlite");
  const bitbucketId = "11111111-1111-4111-8111-111111111111";
  const repositories = new RepositoryStore(path);
  const jobs = new JobStore(path);
  const tokens = new TokenStore(path);

  try {
    const github = repositories.create({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
    const job = (repositoryId: string) =>
      jobs.create({ repositoryId, title: "T", description: "D", provider: "claude", workerId: null } as never).job.id;
    const kept = job(github.id);
    const db = openDatabase(path);
    db.prepare(
      "INSERT INTO repositories (id, provider, owner, name, default_branch, created_at) VALUES (?, 'bitbucket', 'acme', 'old', 'main', ?)",
    ).run(bitbucketId, new Date().toISOString());
    const [finished, queued] = [job(bitbucketId), job(bitbucketId)];
    db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(finished);
    db.exec(
      "INSERT INTO stored_tokens VALUES ('bitbucket_publish', 'sealed', 'abcd', 1), ('slack_bot', 's', 'efgh', 2)",
    );
    db.exec("PRAGMA user_version = 79");
    db.close();
    openDatabase(path).close();

    expect(repositories.list()).toEqual([github]);
    expect(repositories.get(bitbucketId)).toBeNull();
    expect(tokens.list().filter((token) => token.source)).toMatchObject([{ name: "slack_bot" }]);
    // Nothing is left waiting for a worker, and what was done is still there.
    expect(jobs.get(queued)?.state).toBe("stopped");
    expect(jobs.get(finished)?.state).toBe("done");
    expect(jobs.get(kept)?.state).toBe("queued");
  } finally {
    tokens.close();
    jobs.close();
    repositories.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
