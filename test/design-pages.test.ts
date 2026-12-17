import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, expect, test, vi } from "vitest";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthProviders } from "../src/auth/providers.ts";
import { proxy } from "../src/proxy.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuthHttp } from "../src/server/auth/http.ts";
import { openDatabase } from "../src/storage/database.ts";
import { DesignStore } from "../src/storage/designs.ts";
import { GoalStore } from "../src/storage/goals.ts";
import { IdempotencyConflictError, JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SessionStore } from "../src/storage/sessions.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";
const config = parseAuthConfig({
  publicOrigin: "https://factory.example",
  sessionSecret: randomBytes(32).toString("base64url"),
  github: { clientId: "client", clientSecret: "secret", allowedUserId: "12345" },
});
const encode = (text: string) => new TextEncoder().encode(text);
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const pack: Record<string, Uint8Array> = {
  "index.html": encode('<a href="home.html">Home</a>'),
  "home.html": encode("<p>Hi</p>"),
  "brief.md": encode("# Brief"),
  "flow.md": encode("#"),
  "style.md": encode("#"),
  "tokens.json": encode('{"ink":"#111"}'),
  "shots/home.png": png,
};

afterEach(() => {
  vi.unstubAllEnvs();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "factory-design-pages-"));
  const path = join(dir, "factory.sqlite");
  const repositories = new RepositoryStore(path);
  const repository = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const db = openDatabase(path);
  const goals = new GoalStore(db);
  const designs = new DesignStore(db);
  const goal = goals.create({
    repositoryId: repository.id,
    title: "Shop",
    provider: "claude",
    product: true,
    design: "existing",
  });
  const plan = Number(
    db
      .prepare("INSERT INTO goal_plans (goal_id, job_id, generation, plan, created_at) VALUES (?, ?, 1, '{}', 1)")
      .run(goal.id, goal.plannerJobId).lastInsertRowid,
  );
  for (const [file, bytes] of Object.entries(pack)) {
    designs.stage(goal.id, goal.plannerJobId!, 1, file, bytes, 1);
  }
  expect(designs.seal(goal.id, goal.plannerJobId!, 1, plan)).toBe(1);

  const sessions = new SessionStore(path);
  const jobs = new JobStore(path);
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);
  const handle = createAdminApi({
    auth: new AuthHttp(config, new AuthProviders(config, sessions), sessions),
    jobs,
    repositories,
    workers,
    settings,
    goals,
    designs,
    isIdempotencyConflict: (error) => error instanceof IdempotencyConflictError,
  });
  const token = sessions.createForVerifiedIdentity(config, { provider: "github", subject: "12345" }).token;
  const open = (params: { id?: string; version?: string; path?: string }, signedIn = true) =>
    handle(
      "getDesignPage",
      new Request(`https://factory.example/design/${params.id}/${params.version}/${params.path ?? ""}`, {
        headers: signedIn ? { cookie: `__Host-factory_session=${token}` } : {},
      }),
      params,
    );

  return {
    db,
    goal,
    goals,
    designs,
    open,
    close: () => {
      for (const store of [sessions, jobs, workers, settings, repositories]) store.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a signed-in owner gets each file of a version as an inert page", async () => {
  const f = setup();

  try {
    const types: Record<string, string> = {
      "index.html": "text/html; charset=utf-8",
      "home.html": "text/html; charset=utf-8",
      "brief.md": "text/plain; charset=utf-8",
      "tokens.json": "application/json",
      "shots/home.png": "image/png",
    };

    for (const [path, type] of Object.entries(types)) {
      const response = await f.open({ id: f.goal.id, version: "v1", path });
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type")).toBe(type);
      expect(response.headers.get("content-security-policy")).toBe(policy);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(pack[path]);
    }
  } finally {
    f.close();
  }
});

test("the version's own address sends the owner to its index page, so relative links work", async () => {
  const f = setup();

  try {
    const response = await f.open({ id: f.goal.id, version: "v1" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`/design/${f.goal.id}/v1/index.html`);
    expect((await f.open({ id: f.goal.id, version: "v2" })).status).toBe(404);
  } finally {
    f.close();
  }
});

test("signed out, a page sends the browser to the dashboard's sign-in instead of a JSON 401", async () => {
  const f = setup();

  try {
    for (const path of ["index.html", undefined, "nothing.html"]) {
      const response = await f.open({ id: f.goal.id, version: "v1", path }, false);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/");
      expect(await response.text()).toBe("");
    }
  } finally {
    f.close();
  }
});

test("bad versions, unknown goals, odd paths and removed designs are all the same 404", async () => {
  const f = setup();

  try {
    const misses = [
      { id: f.goal.id, version: "v0", path: "index.html" },
      { id: f.goal.id, version: "vx", path: "index.html" },
      { id: f.goal.id, version: "1", path: "index.html" },
      { id: f.goal.id, version: "v01", path: "index.html" },
      { id: f.goal.id, version: "v2", path: "index.html" },
      { id: randomUUID(), version: "v1", path: "index.html" },
      { id: "not-a-goal", version: "v1", path: "index.html" },
      { id: f.goal.id, version: "v1", path: "../x" },
      { id: f.goal.id, version: "v1", path: "../index.html" },
      { id: f.goal.id, version: "v1", path: "shots/../index.html" },
      { id: f.goal.id, version: "v1", path: "INDEX.HTML" },
      { id: f.goal.id, version: "v1", path: "away.html" },
    ];

    for (const miss of misses) {
      const response = await f.open(miss);
      expect(response.status, JSON.stringify(miss)).toBe(404);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("not_found");
    }

    f.designs.remove(f.goal.id);
    for (const path of Object.keys(pack)) {
      expect((await f.open({ id: f.goal.id, version: "v1", path })).status, path).toBe(404);
    }
    expect((await f.open({ id: f.goal.id, version: "v1" })).status).toBe(404);
  } finally {
    f.close();
  }
});

test("a design is served only while its goal is a draft, even if removing it failed", async () => {
  const f = setup();

  try {
    expect((await f.open({ id: f.goal.id, version: "v1", path: "index.html" })).status).toBe(200);
    // Still stored, as when the removal after an approval or a cancel did not happen.
    for (const state of ["approved", "cancelled"]) {
      f.db.prepare("UPDATE goals SET state = ? WHERE id = ?").run(state, f.goal.id);
      expect(f.designs.latest(f.goal.id)).toBe(1);

      for (const params of [
        { id: f.goal.id, version: "v1", path: "index.html" },
        { id: f.goal.id, version: "v1" },
      ]) {
        const response = await f.open(params);
        expect(response.status, state).toBe(404);
        expect(((await response.json()) as { error: { code: string } }).error.code).toBe("not_found");
      }
    }
  } finally {
    f.close();
  }
});

test("the proxy gives design pages the sandbox policy, not the dashboard's", () => {
  vi.stubEnv("FACTORY_DATABASE_PATH", join(tmpdir(), "factory-design-proxy.sqlite"));
  vi.stubEnv("FACTORY_PUBLIC_ORIGIN", "https://factory.example");
  vi.stubEnv("FACTORY_SESSION_SECRET", randomBytes(32).toString("base64url"));
  vi.stubEnv("FACTORY_GITHUB_CLIENT_ID", "client");
  vi.stubEnv("FACTORY_GITHUB_CLIENT_SECRET", "secret");
  vi.stubEnv("FACTORY_GITHUB_ALLOWED_USER_ID", "12345");

  const page = proxy(new NextRequest(`https://factory.example/design/${randomUUID()}/v1/index.html`));
  expect(page.headers.get("content-security-policy")).toBe(policy);

  const dashboard = proxy(new NextRequest("https://factory.example/designs"));
  expect(dashboard.headers.get("content-security-policy")).toContain("default-src 'self'");
});

test("design pages send no referrer, although the dashboard's own rule says same-origin", async () => {
  const { default: nextConfig } = await import("../next.config.mjs");
  const rules = (await nextConfig.headers!()) as { source: string; headers: { key: string; value: string }[] }[];
  // The last rule that matches wins; this one is the only rule for /design.
  const design = rules.filter((rule) => rule.source === "/:path*" || rule.source === "/design/:path*");
  const referrer = design.flatMap((rule) => rule.headers).filter((header) => header.key === "Referrer-Policy");

  expect(referrer.at(-1)?.value).toBe("no-referrer");
  expect(rules.at(-1)?.source).toBe("/design/:path*");
});
