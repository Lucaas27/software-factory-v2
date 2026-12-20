import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthProviders } from "../src/auth/providers.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuthHttp } from "../src/server/auth/http.ts";
import { IdempotencyConflictError, JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SessionStore } from "../src/storage/sessions.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const config = parseAuthConfig({
  publicOrigin: "https://factory.example",
  sessionSecret: randomBytes(32).toString("base64url"),
  github: { clientId: "client", clientSecret: "secret", allowedUserId: "12345" },
});

function world(overview?: () => Promise<unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "factory-apps-api-"));
  const path = join(dir, "factory.sqlite");
  const sessions = new SessionStore(path);
  const jobs = new JobStore(path);
  const repositories = new RepositoryStore(path);
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);
  const handle = createAdminApi({
    auth: new AuthHttp(config, new AuthProviders(config, sessions), sessions),
    jobs,
    repositories,
    workers,
    settings,
    ...(overview ? { apps: { overview } } : {}),
    isIdempotencyConflict: (error) => error instanceof IdempotencyConflictError,
  } as Parameters<typeof createAdminApi>[0]);
  const token = sessions.createForVerifiedIdentity(config, { provider: "github", subject: "12345" }).token;
  const get = (signedIn = true, method = "GET") =>
    handle(
      "listApps",
      new Request("https://factory.example/", {
        method,
        headers: signedIn ? { cookie: `__Host-factory_session=${token}` } : {},
      }),
    );

  return { get, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("the apps list needs a signed-in owner and is a plain read that is never cached", async () => {
  const w = world(async () => ({
    apps: [{ name: "Streaks" }],
    cloudflare: { account: null, subdomain: null, problem: null },
  }));

  try {
    expect((await w.get(false)).status).toBe(401);
    expect((await w.get(true, "POST")).status).toBe(405);

    const found = await w.get();

    expect(found.status).toBe(200);
    expect(found.headers.get("cache-control")).toBe("no-store");
    expect(await found.json()).toEqual({
      apps: [{ name: "Streaks" }],
      cloudflare: { account: null, subdomain: null, problem: null },
    });
  } finally {
    w.done();
  }
});

test("where no app can exist the list is empty", async () => {
  const w = world();

  try {
    expect(await (await w.get()).json()).toEqual({
      apps: [],
      cloudflare: { account: null, subdomain: null, problem: null },
    });
  } finally {
    w.done();
  }
});
