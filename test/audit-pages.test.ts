import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

type Body = { entries: { action: string; summary: string }[]; total: number };

test("the audit log pages through history and filters it by repository, type and who", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-audit-pages-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const workers = new WorkerCredentialStore(path);
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const audit = new AuditStore(path);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    audit,
    isIdempotencyConflict: () => false,
  });
  const read = async (query: string) => {
    const response = await admin("listAudit", new Request(`https://f.example/api/v1/audit?${query}`));

    expect(response.status).toBe(200);
    return (await response.json()) as Body;
  };

  try {
    const app = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
    const site = repositories.ensure({ provider: "github", owner: "acme", name: "site", defaultBranch: "main" });
    const job = (repositoryId: string, title: string) =>
      jobs.create({
        repositoryId,
        title,
        description: "",
        provider: "claude",
        workerId: null,
        changeType: "feat",
      });

    for (const title of ["one", "two", "three"]) {
      job(app.id, title);
    }

    job(site.id, "elsewhere");
    // Entries written in the same millisecond must not fall between two pages.
    audit.record({ action: "settings.changed", summary: "first" }, 1_000);
    audit.record({ action: "settings.changed", summary: "second" }, 1_000);
    audit.record({ action: "repository.checks", summary: "app checks", repositoryId: app.id }, 1_000);

    const pages = await Promise.all([0, 3, 6].map((offset) => read(`limit=3&offset=${offset}`)));
    expect(pages.map((page) => [page.entries.length, page.total])).toEqual([
      [3, 7],
      [3, 7],
      [1, 7],
    ]);
    expect(new Set(pages.flatMap((page) => page.entries.map((entry) => entry.summary))).size).toBe(7);

    const mine = await read(`offset=0&repositoryId=${app.id}`);
    expect(mine.total).toBe(4);
    expect(mine.entries.map((entry) => entry.summary)).not.toContain("first");

    expect((await read("offset=0&type=job")).total).toBe(4);
    expect((await read(`offset=0&type=repository&repositoryId=${app.id}`)).total).toBe(1);
    expect((await read("offset=0&type=settings&actor=you")).total).toBe(2);
    expect((await read("offset=0&actor=worker")).total).toBe(0);

    const bad = await admin("listAudit", new Request("https://f.example/api/v1/audit?offset=0&type=nonsense"));
    expect(bad.status).toBe(400);
  } finally {
    audit.close();
    settings.close();
    repositories.close();
    workers.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
