import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { parseAuthConfig } from "../src/auth/config.ts";
import { AuthProviders } from "../src/auth/providers.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuthHttp } from "../src/server/auth/http.ts";
import { IdempotencyConflictError, JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SessionStore } from "../src/storage/sessions.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { TokenKeyMissingError, TokenStore } from "../src/storage/tokens.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const key = randomBytes(32);
const secret = "ghp_zzqqStoredToken1234";

async function withDatabase(run: (path: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "factory-tokens-"));

  try {
    await run(join(dir, "factory.sqlite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a stored token is sealed, shown only by its last four characters, and the environment wins", () =>
  withDatabase((path) => {
    const tokens = new TokenStore(path, { secretKey: key });

    try {
      expect(tokens.list().every((token) => token.source === null)).toBe(true);
      expect(tokens.set("github_publish", ` ${secret} `)).toMatchObject({ source: "settings", hint: "1234" });
      expect(tokens.read("github_publish")).toBe(secret);

      const raw = new DatabaseSync(path);
      try {
        expect(JSON.stringify(raw.prepare("SELECT * FROM stored_tokens").all())).not.toContain(secret);
      } finally {
        raw.close();
      }

      expect(JSON.stringify(tokens.list())).not.toContain(secret);
      expect(() => tokens.set("github_publish", "has a space")).toThrow();

      // The process environment is not a source of tokens.
      process.env.FACTORY_GITHUB_PUBLISH_TOKEN = "ghp_fromEnvironment99";
      try {
        expect(tokens.read("github_publish")).toBe(secret);
        const empty = new TokenStore(`${path}.empty`, { secretKey: key });
        try {
          expect(empty.read("github_publish")).toBeUndefined();
          expect(empty.list().find((token) => token.name === "github_publish")?.source).toBeNull();
        } finally {
          empty.close();
        }
      } finally {
        delete process.env.FACTORY_GITHUB_PUBLISH_TOKEN;
      }

      // Another key cannot open it, and without a key nothing can be stored.
      const otherKey = new TokenStore(path, { secretKey: randomBytes(32) });
      const noKey = new TokenStore(path, {});
      try {
        expect(otherKey.read("github_publish")).toBeUndefined();
        expect(() => noKey.set("github_read", secret)).toThrow(TokenKeyMissingError);
      } finally {
        otherKey.close();
        noKey.close();
      }

      expect(tokens.remove("github_publish").source).toBeNull();
      expect(tokens.read("github_publish")).toBeUndefined();
    } finally {
      tokens.close();
    }
  }));

const config = parseAuthConfig({
  publicOrigin: "https://factory.example",
  sessionSecret: randomBytes(32).toString("base64url"),
  github: { clientId: "client", clientSecret: "secret", allowedUserId: "12345" },
});

function request(method: string, options: { token?: string; origin?: string; body?: unknown } = {}) {
  const headers = new Headers();

  if (options.token) {
    headers.set("cookie", `__Host-factory_session=${options.token}`);
  }
  if (options.origin) {
    headers.set("origin", options.origin);
  }
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
  }

  return new Request("https://factory.example/api/v1/settings/tokens", {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

test("Settings can add and remove a token through the API, never reading it back", () =>
  withDatabase(async (path) => {
    const sessions = new SessionStore(path);
    const jobs = new JobStore(path);
    const repositories = new RepositoryStore(path);
    const workers = new WorkerCredentialStore(path);
    const settings = new SettingsStore(path);
    const tokens = new TokenStore(path, { secretKey: key });
    const auth = new AuthHttp(config, new AuthProviders(config, sessions), sessions);
    let reads = 0;
    const handle = createAdminApi({
      auth,
      jobs,
      repositories,
      workers,
      settings,
      tokens,
      githubIssues: () => {
        const token = tokens.read("bitbucket_publish");

        return token
          ? {
              listOpenIssues: async () => {
                reads += 1;
                return { issues: [], truncated: false };
              },
            }
          : null;
      },
      isIdempotencyConflict: (error: unknown) => error instanceof IdempotencyConflictError,
    });

    try {
      const token = sessions.createForVerifiedIdentity(config, { provider: "github", subject: "12345" }).token;
      const origin = config.publicOrigin;
      const params = { provider: "github" as const, owner: "owner", name: "repo" };
      repositories.ensure({ ...params, defaultBranch: "main" });
      const issues = () => handle("listRepositoryIssues", request("GET", { token }), params);

      expect((await handle("listTokens", request("GET"))).status).toBe(401);
      expect(await (await issues()).json()).toMatchObject({ error: { code: "github_not_configured" } });
      const attacker = request("PUT", { token, origin: "https://attacker.example", body: { value: secret } });
      expect((await handle("setToken", attacker, { name: "bitbucket_publish" })).status).toBe(403);
      expect(
        (
          await handle("setToken", request("PUT", { token, origin, body: { value: secret } }), {
            name: "not_a_token",
          })
        ).status,
      ).toBe(400);

      const saved = await handle("setToken", request("PUT", { token, origin, body: { value: secret } }), {
        name: "bitbucket_publish",
      });
      expect(saved.status).toBe(200);
      expect(await saved.text()).not.toContain(secret);

      // GitHub is connected by signing in, so no GitHub token can be pasted.
      for (const name of ["github_read", "github_publish", "github_account"]) {
        const refused = await handle("setToken", request("PUT", { token, origin, body: { value: secret } }), { name });

        expect([name, refused.status]).toEqual([name, 400]);
      }

      // The token works straight away, without a restart.
      expect((await issues()).status).toBe(200);
      expect(reads).toBe(1);

      const listed = await (await handle("listTokens", request("GET", { token }))).text();
      expect(listed).not.toContain(secret);
      expect(JSON.parse(listed).tokens).toContainEqual(
        expect.objectContaining({ name: "bitbucket_publish", hint: "1234" }),
      );

      const removed = await handle("removeToken", request("DELETE", { token, origin }), { name: "bitbucket_publish" });
      expect(removed.status).toBe(200);
      expect((await issues()).status).toBe(409);
    } finally {
      tokens.close();
      settings.close();
      workers.close();
      repositories.close();
      jobs.close();
      sessions.close();
    }
  }));
