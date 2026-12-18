import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthProviders } from "../src/auth/providers.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuthHttp } from "../src/server/auth/http.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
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

test("the checklist endpoint answers for an app repository only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-checklist-api-"));
  const path = join(dir, "factory.sqlite");
  const sessions = new SessionStore(path);
  const jobs = new JobStore(path);
  const repositories = new RepositoryStore(path);
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);
  const apps = new AppReleaseStore(path);
  const asked: string[] = [];

  try {
    const app = repositories.create({ provider: "github", owner: "acme", name: "bakery", defaultBranch: "main" });
    repositories.create({ provider: "github", owner: "acme", name: "website", defaultBranch: "main" });
    apps.markApp(app.id);
    const handle = createAdminApi({
      auth: new AuthHttp(config, new AuthProviders(config, sessions), sessions),
      jobs,
      repositories,
      workers,
      settings,
      checklist: {
        isApp: (id) => apps.isApp(id),
        run: async (repository) => {
          asked.push(repository.name);
          return [{ item: "Shared secrets are set", state: "done" }];
        },
      },
      isIdempotencyConflict: (error) => error instanceof IdempotencyConflictError,
    });
    const token = sessions.createForVerifiedIdentity(config, { provider: "github", subject: "12345" }).token;
    const get = (name: string, signedIn = true) =>
      handle(
        "getRepositoryChecklist",
        new Request("https://factory.example/", {
          headers: signedIn ? { cookie: `__Host-factory_session=${token}` } : {},
        }),
        { provider: "github", owner: "acme", name },
      );

    expect((await get("bakery", false)).status).toBe(401);

    const found = await get("bakery");
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({ items: [{ item: "Shared secrets are set", state: "done" }] });

    expect((await get("website")).status).toBe(404);
    expect((await get("missing")).status).toBe(404);
    expect(asked).toEqual(["bakery"]);
  } finally {
    apps.close();
    settings.close();
    workers.close();
    repositories.close();
    jobs.close();
    sessions.close?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
