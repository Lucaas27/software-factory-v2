import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { githubReleases, ReleasePublishError } from "../src/releases/github.ts";
import { bumpFor, nextVersion, releaseNotes } from "../src/releases/plan.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { openDatabase } from "../src/storage/database.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { ReleaseStore } from "../src/storage/releases.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

test("versions and notes follow semantic-release's rules", () => {
  expect(bumpFor([{ changeType: "chore" }, { changeType: "fix" }])).toBe("patch");
  expect(bumpFor([{ changeType: "fix" }, { changeType: "feat" }])).toBe("minor");
  expect(bumpFor([{ changeType: "docs" }])).toBeNull();
  expect(nextVersion(null, "patch")).toBe("1.0.0");
  expect(nextVersion("1.4.2", "patch")).toBe("1.4.3");
  expect(nextVersion("1.4.2", "minor")).toBe("1.5.0");
  expect(nextVersion("1.4.2", "major")).toBe("2.0.0");
  const notes = releaseNotes("1.5.0", new Date("2026-12-11T00:00:00Z"), [
    {
      jobId: "a",
      title: "Add export",
      changeType: "feat",
      pullRequestUrl: "https://github.com/a/b/pull/3",
      pullRequestNumber: 3,
    },
    { jobId: "b", title: "Fix\\nlogin", changeType: "fix", pullRequestUrl: null, pullRequestNumber: null },
  ]);
  expect(notes).toBe(
    "## 1.5.0 (2026-12-11)\n\n### Features\n\n* Add export ([#3](https://github.com/a/b/pull/3))\n\n" +
      "### Bug Fixes\n\n* Fix\\nlogin\n",
  );
});

test("publishing releases merged jobs once, checking pull requests the factory did not merge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-releases-"));
  const path = join(dir, "factory.sqlite");
  const stores = {
    jobs: new JobStore(path),
    workers: new WorkerCredentialStore(path),
    repositories: new RepositoryStore(path),
    settings: new SettingsStore(path),
    audit: new AuditStore(path),
    releases: new ReleaseStore(path),
  };
  const created: { owner: string; tag: string; notes: string }[] = [];
  const merged = new Set([11]);
  let publisher: ReturnType<typeof githubReleases> | null = null;
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    ...stores,
    releasePublisher: () => publisher,
    isIdempotencyConflict: () => false,
  });
  const db = openDatabase(path);
  const repository = stores.repositories.ensure({
    provider: "github",
    owner: "acme",
    name: "app",
    defaultBranch: "main",
  });
  const finished = (title: string, changeType: "feat" | "fix", status: string, number: number) => {
    const { job } = stores.jobs.create({
      repositoryId: repository.id,
      title,
      description: "",
      provider: "claude",
      workerId: null,
      changeType,
    });
    db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(job.id);
    db.prepare(`INSERT INTO job_deliveries (job_id, generation, status, branch, pull_request_url, pull_request_number, detail, created_at)
      VALUES (?, 1, ?, 'b', ?, ?, 'd', 0)`).run(job.id, status, `https://github.com/acme/app/pull/${number}`, number);
    return job;
  };
  const get = async () =>
    (
      await admin("getReleases", new Request(`https://f.example/api/v1/releases/${repository.id}`), {
        id: repository.id,
      })
    ).json() as Promise<{ next: { version: string } | null; canPublish: boolean; candidates: unknown[] }>;
  const publish = (body: object = {}) =>
    admin(
      "publishRelease",
      new Request(`https://f.example/api/v1/releases/${repository.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { id: repository.id },
    );

  try {
    finished("Fix login", "fix", "merged", 10);
    finished("Add export", "feat", "pull_request_open", 11);
    finished("Add import", "feat", "pull_request_open", 12);
    expect(await get()).toMatchObject({ next: { version: "1.0.0" }, canPublish: false });
    expect((await publish()).status).toBe(409);

    publisher = {
      pullState: async () => "open",
      merged: async (_owner, _name, number) => merged.has(number),
      create: async (owner, _name, input) => {
        created.push({ owner, tag: input.tag, notes: input.notes });
        return "https://github.com/acme/app/releases/tag/v1.0.0";
      },
    };
    const first = await publish();
    expect(first.status).toBe(201);
    expect(created[0].tag).toBe("v1.0.0");
    expect(created[0].notes).toContain("* Add export ([#11]");
    expect(created[0].notes).toContain("* Fix login ([#10]");
    expect(created[0].notes).not.toContain("Add import");

    expect((await get()).candidates).toHaveLength(1);
    const again = await publish();
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe("nothing_to_release");

    merged.add(12);
    expect((await publish({ major: true })).status).toBe(201);
    expect(created[1].tag).toBe("v2.0.0");
    expect(stores.releases.history(repository.id).map((release) => release.version)).toEqual(["2.0.0", "1.0.0"]);
    expect(stores.audit.timeline({}).map((entry) => entry.summary)).toContain(
      "Released v1.0.0 of acme/app with 2 jobs",
    );
  } finally {
    db.close();
    Object.values(stores).forEach((store) => store.close());
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the GitHub calls send the token only in the header and explain refusals", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const responses = [
    reply(200, { merged: true }),
    reply(201, { html_url: "https://github.com/a/b/releases/tag/v1.0.0" }),
    reply(422, {}),
  ];
  const client = githubReleases({
    token: "ghp_secret",
    fetcher: (async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), init });
      return responses.shift()!;
    }) as unknown as typeof fetch,
  });

  expect(await client.merged("a", "b", 3)).toBe(true);
  expect(await client.create("a", "b", { tag: "v1.0.0", target: "main", title: "v1.0.0", notes: "n" })).toBe(
    "https://github.com/a/b/releases/tag/v1.0.0",
  );
  await expect(client.create("a", "b", { tag: "v1.0.0", target: "main", title: "v1.0.0", notes: "n" })).rejects.toThrow(
    ReleasePublishError,
  );
  expect(seen[1].url).toBe("https://api.github.com/repos/a/b/releases");
  expect(JSON.parse(String(seen[1].init.body))).toEqual({
    tag_name: "v1.0.0",
    target_commitish: "main",
    name: "v1.0.0",
    body: "n",
  });
  expect(
    seen.every(({ url, init }) => !url.includes("ghp_secret") && !String(init.body ?? "").includes("ghp_secret")),
  ).toBe(true);
  await expect(client.merged("../x", "b", 1)).rejects.toThrow();
});
