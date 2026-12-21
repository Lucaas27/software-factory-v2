import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { openDatabase } from "../src/storage/database.ts";
import { currentVersion } from "../src/storage/migrations/index.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";

function withStores(run: (stores: { path: string; repositories: RepositoryStore; apps: AppReleaseStore }) => void) {
  const dir = mkdtempSync(join(tmpdir(), "factory-app-releases-"));
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const apps = new AppReleaseStore(path);

  try {
    run({ path, repositories, apps });
  } finally {
    apps.close();
    repositories.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const input = (name: string) => ({ provider: "github" as const, owner: "acme", name, defaultBranch: "main" });

test("only repositories marked as apps are listed, with the last announced commit", () =>
  withStores(({ repositories, apps }) => {
    const plain = repositories.ensure(input("plain"));
    const app = repositories.ensure(input("streaks"));

    expect(apps.appRepositories()).toEqual([]);
    apps.markApp(app.id);
    apps.markApp(app.id);
    expect(apps.appRepositories()).toEqual([
      {
        id: app.id,
        owner: "acme",
        name: "streaks",
        defaultBranch: "main",
        releasedSha: null,
        lastOkSha: null,
        lastOkAt: null,
        lastFailedAt: null,
        phone: true,
      },
    ]);

    apps.markReleased(app.id, "abc123");
    expect(apps.appRepositories()[0]?.releasedSha).toBe("abc123");
    expect(plain.id).not.toBe(app.id);
  }));

test("a removed repository is no longer watched", () =>
  withStores(({ repositories, apps }) => {
    const app = repositories.ensure(input("streaks"));
    apps.markApp(app.id);
    repositories.remove(app.id);

    expect(apps.appRepositories()).toEqual([]);
  }));

test("migration 067 adds the columns to a version 66 database, keeps rows, and runs twice without harm", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-migrate-"));
  const path = join(dir, "factory.sqlite");

  try {
    // A database as version 66 leaves it: no app columns on repositories.
    const old = openDatabase(path);
    old.exec(`
      INSERT INTO repositories (id, provider, owner, name, default_branch, created_at)
        VALUES ('r1', 'github', 'acme', 'old', 'main', '2026-12-01T00:00:00.000Z');
      ALTER TABLE repositories DROP COLUMN app_template;
      ALTER TABLE repositories DROP COLUMN released_sha;
      PRAGMA user_version = 66;
    `);
    expect(
      old.prepare("SELECT 1 FROM pragma_table_info('repositories') WHERE name = 'app_template'").get(),
    ).toBeUndefined();
    old.close();

    const first = openDatabase(path);
    expect(first.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: currentVersion });
    expect(first.prepare("SELECT app_template, released_sha FROM repositories WHERE id = 'r1'").get()).toMatchObject({
      app_template: 0,
      released_sha: null,
    });
    first.exec("PRAGMA user_version = 66");
    first.close();

    // Run again from 66: the columns exist, so nothing is added twice.
    const second = openDatabase(path);
    expect(second.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: currentVersion });
    expect(second.prepare("SELECT name FROM repositories").all()).toHaveLength(1);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("staging's last ok commit and last failure are kept", () =>
  withStores(({ repositories, apps }) => {
    const app = repositories.ensure(input("streaks"));
    apps.markApp(app.id);

    apps.markOk(app.id, "abc123", "2026-12-18T10:00:00.000Z");
    apps.markFailed(app.id, "2026-12-18T11:00:00.000Z");

    expect(apps.appRepositories()[0]).toMatchObject({
      lastOkSha: "abc123",
      lastOkAt: "2026-12-18T10:00:00.000Z",
      lastFailedAt: "2026-12-18T11:00:00.000Z",
    });
  }));

test("an app has a phone app unless it was marked web only, and marking again keeps the choice it names", () =>
  withStores(({ repositories, apps }) => {
    const both = repositories.ensure(input("both"));
    const web = repositories.ensure(input("web"));
    apps.markApp(both.id);
    apps.markApp(web.id, { phone: false });

    expect(repositories.hasPhoneApp(both.id)).toBe(true);
    expect(repositories.hasPhoneApp(web.id)).toBe(false);
    // A repository that is not an app has no phone app to speak of.
    expect(repositories.hasPhoneApp(repositories.ensure(input("plain")).id)).toBe(false);

    apps.markApp(web.id, { phone: false });
    expect(repositories.hasPhoneApp(web.id)).toBe(false);
    expect(apps.appRepositories().find((one) => one.name === "web")).toMatchObject({ phone: false });
    expect(apps.appRepositories().find((one) => one.name === "both")).toMatchObject({ phone: true });
  }));

test("staging's links are kept per app, and a run that names one link leaves the other", () =>
  withStores(({ repositories, apps }) => {
    const app = repositories.ensure(input("streaks"));
    apps.markApp(app.id);
    expect(apps.stagingLinks(app.id)).toEqual({});

    apps.setStagingLinks(app.id, { web: "https://web.example", phone: "https://phone.example" });
    apps.setStagingLinks(app.id, { web: "https://web2.example" });

    expect(apps.stagingLinks(app.id)).toEqual({ web: "https://web2.example", phone: "https://phone.example" });
  }));
