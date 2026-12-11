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

const identity = { name: "Lucas Gomes", email: "60785299+Lucaas27@users.noreply.github.com" };

function directory(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "factory-git-identity-"));

  return { dir, path: join(dir, "factory.sqlite") };
}

test("the commit author is kept across connections and can be cleared", () => {
  const { dir, path } = directory();
  const first = new SettingsStore(path);
  const second = new SettingsStore(path);

  try {
    expect(first.gitIdentity()).toBeNull();
    expect(first.setGitIdentity({ name: "  Lucas Gomes ", email: ` ${identity.email} ` })).toEqual(identity);
    expect(second.gitIdentity()).toEqual(identity);
    expect(first.setGitIdentity({ name: "Someone Else", email: "else@example.com" })).toEqual({
      name: "Someone Else",
      email: "else@example.com",
    });
    expect(second.gitIdentity()).toEqual({ name: "Someone Else", email: "else@example.com" });
    first.setGitIdentity(null);
    expect(second.gitIdentity()).toBeNull();
  } finally {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a name or email that git would reject or that could inject a header is refused", () => {
  const { dir, path } = directory();
  const store = new SettingsStore(path);

  try {
    for (const bad of [
      { name: "", email: identity.email },
      { name: "Lucas <evil>", email: identity.email },
      { name: "Line\nbreak", email: identity.email },
      { name: "Lucas", email: "not-an-email" },
      { name: "Lucas", email: "a b@example.com" },
      { name: "Lucas", email: "<a@example.com>" },
      { name: "x".repeat(201), email: identity.email },
    ]) {
      expect(() => store.setGitIdentity(bad)).toThrow();
    }
    expect(store.gitIdentity()).toBeNull();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the commit author is set over the admin API with a session and a same-origin request", async () => {
  const { dir, path } = directory();
  const config = parseAuthConfig({
    publicOrigin: "https://factory.example",
    sessionSecret: randomBytes(32).toString("base64url"),
    github: { clientId: "client", clientSecret: "secret", allowedUserId: "12345" },
  });
  const sessions = new SessionStore(path);
  const settings = new SettingsStore(path);
  const handle = createAdminApi({
    auth: new AuthHttp(config, new AuthProviders(config, sessions), sessions),
    jobs: new JobStore(path),
    repositories: new RepositoryStore(path),
    workers: new WorkerCredentialStore(path),
    settings,
    isIdempotencyConflict: (error) => error instanceof IdempotencyConflictError,
  });
  const call = (
    action: "getGitIdentity" | "setGitIdentity" | "clearGitIdentity",
    options: {
      method: string;
      token?: string;
      origin?: string;
      body?: unknown;
    },
  ) => {
    const headers = new Headers();

    if (options.token) headers.set("cookie", `__Host-factory_session=${options.token}`);
    if (options.origin) headers.set("origin", options.origin);
    if (options.body !== undefined) headers.set("content-type", "application/json");

    return handle(
      action,
      new Request("https://factory.example/api/v1/git-identity", {
        method: options.method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      }),
    );
  };

  try {
    const token = sessions.createForVerifiedIdentity(config, { provider: "github", subject: "12345" }).token;
    const origin = config.publicOrigin;

    expect((await call("getGitIdentity", { method: "GET" })).status).toBe(401);
    expect((await call("setGitIdentity", { method: "PUT", token, body: identity })).status).toBe(403);
    expect(
      (await call("setGitIdentity", { method: "PUT", token, origin: "https://attacker.example", body: identity }))
        .status,
    ).toBe(403);
    expect(settings.gitIdentity()).toBeNull();

    expect(
      (await call("setGitIdentity", { method: "PUT", token, origin, body: { name: "x", email: "bad" } })).status,
    ).toBe(400);
    expect((await call("setGitIdentity", { method: "PUT", token, origin, body: identity })).status).toBe(200);
    expect(await (await call("getGitIdentity", { method: "GET", token })).json()).toEqual({ identity });
    expect(settings.gitIdentity()).toEqual(identity);

    expect((await call("clearGitIdentity", { method: "DELETE", token, origin })).status).toBe(204);
    expect(await (await call("getGitIdentity", { method: "GET", token })).json()).toEqual({ identity: null });
  } finally {
    settings.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
