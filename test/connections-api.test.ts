import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { listTools } from "../src/gateway/tools.ts";
import { createAdminApi } from "../src/server/admin/api.ts";
import type { AdminAction } from "../src/server/admin/types.ts";
import { ConnectionStore } from "../src/storage/connections.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { SignInStore } from "../src/storage/sign-ins.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";
import { fakeOauth, issuer, server } from "./fake-oauth.ts";

const key = randomBytes(32);
const token = "sbp_secret_token_value";
const address = `https://mcp.supabase.com/mcp?project_ref=${"a".repeat(20)}`;
const input = { name: "supabase", url: address, token };
const offered = [
  { name: "list_tables", description: "Lists tables", readOnly: true },
  { name: "apply_migration", description: "", readOnly: false },
  { name: "execute_sql", description: "", readOnly: false },
];
const params = { provider: "github", owner: "acme", name: "app" };
const methods: Partial<Record<AdminAction, string>> = {
  listConnections: "GET",
  addConnection: "POST",
  removeConnection: "DELETE",
  getRepositoryConnections: "GET",
  setRepositoryConnections: "PUT",
  listJobCalls: "GET",
  refreshConnectionTools: "POST",
  setConnection: "PUT",
  startConnectionSignIn: "POST",
  finishConnectionSignIn: "GET",
  removeRepository: "DELETE",
};

function setup(
  options: {
    allowed?: boolean;
    signedIn?: boolean;
    sameOrigin?: boolean;
    listFails?: string;
    oauth?: ReturnType<typeof fakeOauth>;
  } = {},
) {
  const asked: { url: string; token: string | null }[] = [];
  const dir = mkdtempSync(join(tmpdir(), "factory-connections-api-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const repositories = new RepositoryStore(path);
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);
  const connections = new ConnectionStore(path, { secretKey: key });
  const signIns = new SignInStore(path, { secretKey: key });
  const app = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const audit: string[] = [];
  const handle = createAdminApi({
    auth: {
      authenticate: () => (options.signedIn === false ? null : {}),
      hasTrustedOrigin: () => options.sameOrigin !== false,
    },
    jobs,
    repositories,
    workers,
    settings,
    connections,
    signIns,
    publicOrigin: "https://factory.example",
    ...(options.oauth ? { oauthFetcher: options.oauth.fetcher } : {}),
    connectionsAllowed: options.allowed !== false,
    listTools: async (server) => {
      if (options.oauth) {
        return listTools(server, options.oauth.fetcher);
      }
      asked.push(server);
      if (options.listFails) {
        throw new Error(options.listFails);
      }
      return offered;
    },
    audit: {
      record: (entry) => audit.push(`${entry.action}: ${entry.summary}`),
      timeline: () => [],
      page: () => ({ entries: [] }) as never,
    },
    isIdempotencyConflict: () => false,
  });
  const call = async (action: AdminAction, more: Record<string, string> = {}, body?: object) => {
    const response = await handle(
      action,
      new Request("https://factory.example/", {
        method: methods[action]!,
        ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
      }),
      more,
    );
    const text = await response.text();
    expect(text).not.toContain(token);
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  /** The callback as the browser makes it: a plain GET carrying the cookie set when it left. */
  const comeBack = async (query: Record<string, string>, cookie?: string) => {
    const url = `https://factory.example/api/v1/connections/oauth/callback?${new URLSearchParams(query)}`;
    const response = await handle(
      "finishConnectionSignIn",
      new Request(url, cookie ? { headers: { cookie } } : {}),
      {},
    );

    return response.headers.get("location") ?? String(response.status);
  };
  /** Starts a sign-in and returns what the browser holds: where it was sent, and the cookie. */
  const leave = async (id: string) => {
    const response = await handle(
      "startConnectionSignIn",
      new Request("https://factory.example/", { method: "POST" }),
      { id },
    );
    const body = await response.json();
    const set = response.headers.get("set-cookie") ?? "";

    return { status: response.status, body, set, cookie: set.split(";")[0]! };
  };

  return {
    call,
    comeBack,
    leave,
    asked,
    signIns,
    audit,
    app,
    jobs,
    connections,
    remove: () => {
      connections.close();
      signIns.close();
      settings.close();
      workers.close();
      repositories.close();
      jobs.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("connections need a session and, to change them, the factory's own origin", async () => {
  const signedOut = setup({ signedIn: false });
  const elsewhere = setup({ sameOrigin: false });

  try {
    expect((await signedOut.call("listConnections")).status).toBe(401);
    expect((await elsewhere.call("addConnection", {}, input)).status).toBe(403);
    expect((await elsewhere.call("setRepositoryConnections", params, { choices: [] })).status).toBe(403);
    expect((await elsewhere.call("refreshConnectionTools", { id: randomUUID() })).status).toBe(403);
    expect((await elsewhere.call("listConnections")).status).toBe(200);
  } finally {
    signedOut.remove();
    elsewhere.remove();
  }
});

test("without sign-in or a user of its own for agents, no connection can be added", async () => {
  const world = setup({ allowed: false });

  try {
    const refused = await world.call("addConnection", {}, input);

    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("connections_unavailable");
    expect((await world.call("listConnections")).body).toEqual({ connections: [], allowed: false });
  } finally {
    world.remove();
  }
});

test("a connection is added, switched on for a repository and removed, and its token never comes back", async () => {
  const world = setup();

  try {
    const added = await world.call("addConnection", {}, input);
    expect(added.status).toBe(201);
    const { id } = added.body.connection;
    expect((await world.call("addConnection", {}, input)).body.error.code).toBe("connection_exists");
    expect(
      (await world.call("addConnection", {}, { ...input, name: "x", url: "https://mcp.supabase.com/mcp" })).body.error
        .message,
    ).toContain("project_ref");
    expect((await world.call("listConnections")).body.connections).toHaveLength(1);

    // Asked to be read-only, the server cannot write through execute_sql, so no warning is due for it.
    const reading = [offered[0], { ...offered[2], readOnly: true }];
    expect((await world.call("getRepositoryConnections", params)).body).toEqual({
      connections: [{ id, name: "supabase", tools: reading, allowed: [] }],
    });
    const choices = [{ connectionId: id, tools: ["list_tables"] }];
    expect((await world.call("setRepositoryConnections", params, { choices })).body).toEqual({
      connections: [{ id, name: "supabase", tools: reading, allowed: ["list_tables"] }],
    });
    const unknown = { choices: [{ connectionId: randomUUID(), tools: [] }] };
    expect((await world.call("setRepositoryConnections", params, unknown)).status).toBe(404);
    expect((await world.call("getRepositoryConnections", { ...params, name: "other" })).status).toBe(404);

    expect((await world.call("removeConnection", { id })).status).toBe(204);
    expect((await world.call("removeConnection", { id })).status).toBe(404);
    expect((await world.call("getRepositoryConnections", params)).body).toEqual({ connections: [] });

    expect(world.audit).toEqual([
      "connection.added: Added the connection supabase",
      "repository.connections: Switched on for acme/app: supabase",
      "connection.removed: Removed the connection supabase",
    ]);
  } finally {
    world.remove();
  }
});

test("a repository can be saved however many connections there are", async () => {
  const world = setup();

  try {
    const choices = [];
    for (let index = 0; index < 25; index++) {
      const added = await world.call("addConnection", {}, { name: `server-${index}`, url: "https://a.example/mcp" });
      choices.push({ connectionId: added.body.connection.id, tools: ["list_tables"] });
    }

    expect((await world.call("setRepositoryConnections", params, { choices })).status).toBe(200);
  } finally {
    world.remove();
  }
});

test("adding a connection reads its tools with its token, and they can be read again", async () => {
  const world = setup();

  try {
    const added = await world.call("addConnection", {}, input);
    const { id } = added.body.connection;
    expect(added.body.connection.tools).toEqual(offered);
    expect(added.body.warning).toBeUndefined();
    expect((await world.call("refreshConnectionTools", { id })).body.connection.tools).toEqual(offered);
    expect(world.asked).toEqual([
      { url: `${address}&read_only=true`, token },
      { url: `${address}&read_only=true`, token },
    ]);
  } finally {
    world.remove();
  }
});

test("a server whose tools cannot be read is still saved, and why is said", async () => {
  const world = setup({ listFails: "The server refused the sign-in" });

  try {
    const added = await world.call("addConnection", {}, input);

    expect(added.status).toBe(201);
    expect(added.body.warning).toBe("The server refused the sign-in");
    expect((await world.call("listConnections")).body.connections).toHaveLength(1);
  } finally {
    world.remove();
  }
});

test("an error from below is not passed to the person", async () => {
  const world = setup({ listFails: `getaddrinfo ${token}` });

  try {
    expect((await world.call("addConnection", {}, input)).body.warning).toBe("The server did not answer");
  } finally {
    world.remove();
  }
});

test.each([
  "http://mcp.example.com/mcp",
  "https://127.0.0.1/mcp",
  "https://169.254.169.254/latest",
  "https://user:pass@mcp.example.com/mcp",
])("the address %s is refused", async (url) => {
  const world = setup();

  try {
    expect((await world.call("addConnection", {}, { name: "other", url })).status).toBe(400);
    expect(world.asked).toEqual([]);
  } finally {
    world.remove();
  }
});

test("a Supabase project can be allowed to change things, which shows its other tools", async () => {
  const world = setup();

  try {
    const { id } = (await world.call("addConnection", {}, input)).body.connection;
    const changed = await world.call("setConnection", { id }, { allowChanges: true });

    expect(changed.body.connection.allowChanges).toBe(true);
    expect(world.asked.at(-1)!.url).toBe(address);
    expect((await world.call("getRepositoryConnections", params)).body.connections[0].tools).toEqual(offered);
    expect(world.audit.at(-1)).toBe("connection.changed: Allowed changes through supabase");

    const custom = await world.call("addConnection", {}, { name: "docs", url: "https://a.example/mcp" });
    const refused = await world.call("setConnection", { id: custom.body.connection.id }, { allowChanges: true });
    expect(refused.status).toBe(404);
  } finally {
    world.remove();
  }
});

test("removing a repository switches its connections off, so adding it again starts with none", async () => {
  const world = setup();

  try {
    const { id } = (await world.call("addConnection", {}, input)).body.connection;
    await world.call("setRepositoryConnections", params, { choices: [{ connectionId: id, tools: ["list_tables"] }] });
    await world.call("removeRepository", params);
    expect(world.connections.forRepository(world.app.id)).toEqual([]);
  } finally {
    world.remove();
  }
});

test("a job's connection calls are listed", async () => {
  const world = setup();

  try {
    const job = world.jobs.create({
      repositoryId: world.app.id,
      title: "Read",
      description: "",
      provider: "claude",
      workerId: null,
    }).job;
    world.connections.logCall({
      jobId: job.id,
      generation: 1,
      connection: "supabase",
      tool: "list_tables",
      status: "ok",
    });

    expect((await world.call("listJobCalls", { id: job.id })).body.calls).toMatchObject([
      { connection: "supabase", tool: "list_tables", status: "ok" },
    ]);
    expect((await world.call("listJobCalls", { id: randomUUID() })).status).toBe(404);
  } finally {
    world.remove();
  }
});

async function signingIn(oauth = fakeOauth()) {
  const world = setup({ oauth });
  const { id } = (await world.call("addConnection", {}, { name: "docs", url: server })).body.connection;

  return { ...world, oauth, id };
}

test("signing in by browser leaves with a challenge and comes back signed in, with the server's tools", async () => {
  const world = await signingIn();

  try {
    const left = await world.leave(world.id);
    const url = new URL(left.body.url);
    expect(left.body).toMatchObject({ at: "auth.example.com", server: "mcp.example.com" });
    expect(url.searchParams.get("redirect_uri")).toBe("https://factory.example/api/v1/connections/oauth/callback");
    expect(left.set).toContain("HttpOnly");
    expect(left.set).toContain("SameSite=Lax");
    expect(left.set).toContain("Secure");
    const query = { code: "c", state: url.searchParams.get("state")!, iss: issuer };

    expect(await world.comeBack(query, left.cookie)).toBe("https://factory.example/settings?signin=done");
    const [found] = (await world.call("listConnections")).body.connections;
    expect(found).toMatchObject({ auth: "oauth", signInNeeded: false, tools: [{ name: "read" }] });
    expect(JSON.stringify([found, world.audit, left.body])).not.toMatch(/access-\d|refresh-\d|client-secret/);
    expect(world.audit.at(-1)).toBe("connection.signed_in: Signed in to docs");

    // The same answer a second time changes nothing.
    expect(await world.comeBack(query, left.cookie)).toBe("https://factory.example/settings?signin=failed");
    expect(world.oauth.tokens()).toHaveLength(1);
  } finally {
    world.remove();
  }
});

test("an answer with the wrong state, browser or issuer, or a refusal, changes nothing", async () => {
  const world = await signingIn();
  const failed = "https://factory.example/settings?signin=failed";

  try {
    const wrong: ((query: Record<string, string>, cookie: string) => Promise<string>)[] = [
      (query, cookie) => world.comeBack({ ...query, state: "other" }, cookie),
      (query) => world.comeBack(query),
      (query) => world.comeBack(query, "factory_sign_in=someone-else"),
      (query, cookie) => world.comeBack({ ...query, iss: "https://evil.example" }, cookie),
      (query, cookie) => world.comeBack({ state: query.state!, error: "access_denied", iss: issuer }, cookie),
    ];

    for (const attempt of wrong) {
      const left = await world.leave(world.id);
      const state = new URL(left.body.url).searchParams.get("state")!;

      expect(await attempt({ code: "c", state, iss: issuer }, left.cookie)).toBe(failed);
    }
    expect(world.oauth.tokens()).toEqual([]);
    expect(world.connections.get(world.id).auth).toBe("none");
  } finally {
    world.remove();
  }
});

test("a failed sign-in leaves a one-line reason in the log, never the code", async () => {
  const world = await signingIn();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  try {
    const left = await world.leave(world.id);
    const state = new URL(left.body.url).searchParams.get("state")!;

    await world.comeBack({ code: "secret-code", state, iss: issuer });
    await world.comeBack({ state, error: "access_denied", iss: issuer }, left.cookie);

    const lines = logged.mock.calls.map((call) => String(call[0]));

    expect(lines).toContain("[connections] sign-in failed: no sign-in was started in this browser");
    expect(lines).toContain("[connections] sign-in failed: the service answered access_denied");
    expect(lines.join("\n")).not.toContain("secret-code");
  } finally {
    logged.mockRestore();
    world.remove();
  }
});

test("a server that cannot be signed in to safely says why", async () => {
  const world = await signingIn(fakeOauth({ metadata: { code_challenge_methods_supported: ["plain"] } }));

  try {
    const left = await world.leave(world.id);

    expect(left.status).toBe(400);
    expect(left.body.error.code).toBe("sign_in_refused");
    expect(left.body.error.message).toContain("PKCE");
  } finally {
    world.remove();
  }
});

test("signing in again asks for what the server wants now, and leaves the old sign-in be until it comes back", async () => {
  const options = { challenge: null, resource: { scopes_supported: ["read"] } as Record<string, unknown> };
  const world = await signingIn(fakeOauth(options));
  const scopeAsked = async () => {
    const left = await world.leave(world.id);
    return { left, url: new URL(left.body.url) };
  };

  try {
    const first = await scopeAsked();
    await world.comeBack({ code: "c", state: first.url.searchParams.get("state")!, iss: issuer }, first.left.cookie);
    options.resource = { scopes_supported: ["read", "write"] };
    const second = await scopeAsked();

    expect(second.url.searchParams.get("scope")).toBe("read write offline_access");
    // Leaving, and then not finishing, changes nothing.
    expect(world.signIns.client(world.id)!.scope).toBe("read offline_access");
    expect(world.connections.get(world.id).auth).toBe("oauth");
    const state = second.url.searchParams.get("state")!;
    await world.comeBack({ code: "c", state, iss: issuer }, second.left.cookie);
    expect(world.signIns.client(world.id)!.scope).toBe("read write offline_access");
    // Registered each time, so one the service has forgotten is never used again.
    expect(world.oauth.seen.filter((item) => item.url === `${issuer}/register`)).toHaveLength(2);
  } finally {
    world.remove();
  }
});

const supabaseClient = {
  issuer,
  authorizationEndpoint: `${issuer}/authorize`,
  tokenEndpoint: `${issuer}/token`,
  resource: address,
  scope: null,
  clientId: "factory",
  clientSecret: null,
  authMethod: "none" as const,
  redirectUri: "https://factory.example/api/v1/connections/oauth/callback",
  issParameter: true,
};

test("switching changes off removes the browser sign-in without complaining that tools cannot be read", async () => {
  const world = setup();

  try {
    const { id } = (await world.call("addConnection", {}, { name: "db", url: address, allowChanges: true })).body
      .connection;
    world.signIns.saveSignIn(id, supabaseClient, { access: "a", refresh: "r", expiresAt: 0 });
    const reads = world.asked.length;
    const changed = await world.call("setConnection", { id }, { allowChanges: false });

    expect(changed.body).toMatchObject({ connection: { auth: "none" } });
    expect(changed.body.warning).toBeUndefined();
    expect(world.asked).toHaveLength(reads);
  } finally {
    world.remove();
  }
});

test.each(["/register", "/token"])("changes switched off while %s is out keep no sign-in", async (path) => {
  let switchOff = () => {};
  const oauth = fakeOauth({ resource: { resource: address } });
  const fetcher = oauth.fetcher;
  oauth.fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input)).pathname === path) {
      switchOff();
    }

    return fetcher(input, init);
  }) as typeof fetch;
  const world = setup({ oauth });

  try {
    const { id } = (await world.call("addConnection", {}, { name: "db", url: address, allowChanges: true })).body
      .connection;
    switchOff = () => world.connections.setAllowChanges(id, false);
    const left = await world.leave(id);

    if (left.status === 200) {
      const state = new URL(left.body.url).searchParams.get("state")!;
      await world.comeBack({ code: "c", state, iss: issuer }, left.cookie);
    } else {
      expect(left.body.error.code).toBe("sign_in_refused");
    }

    expect(world.connections.get(id)).toMatchObject({ auth: "none", allowChanges: false });
  } finally {
    world.remove();
  }
});

test("a name an agent already uses is refused with the reason", async () => {
  const world = setup();

  try {
    const added = await world.call("addConnection", {}, { name: "shell", url: address, token });

    expect(added.status).toBe(400);
    expect(added.body.error).toMatchObject({ code: "invalid_name" });
    expect(added.body.error.message).toContain("Copilot");
  } finally {
    world.remove();
  }
});
