import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import type { AdminAction } from "../src/server/admin/types.ts";
import { ConnectionStore } from "../src/storage/connections.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const key = randomBytes(32);
const token = "sbp_secret_token_value";
const input = { name: "supabase", projectRef: "a".repeat(20), token };
const params = { provider: "github", owner: "acme", name: "app" };
const methods: Partial<Record<AdminAction, string>> = {
  listConnections: "GET",
  addConnection: "POST",
  removeConnection: "DELETE",
  getRepositoryConnections: "GET",
  setRepositoryConnections: "PUT",
  listJobCalls: "GET",
  removeRepository: "DELETE",
};

function setup(options: { allowed?: boolean; signedIn?: boolean; sameOrigin?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-connections-api-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const repositories = new RepositoryStore(path);
  const workers = new WorkerCredentialStore(path);
  const settings = new SettingsStore(path);
  const connections = new ConnectionStore(path, { secretKey: key });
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
    connectionsAllowed: options.allowed !== false,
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

  return {
    call,
    audit,
    app,
    jobs,
    connections,
    remove: () => {
      connections.close();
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
    expect((await elsewhere.call("setRepositoryConnections", params, { connectionIds: [] })).status).toBe(403);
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
    expect((await world.call("listConnections")).body).toEqual({ connections: [] });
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
    expect((await world.call("addConnection", {}, { ...input, name: "x", projectRef: "a&b" })).status).toBe(400);
    expect((await world.call("listConnections")).body.connections).toHaveLength(1);

    expect((await world.call("getRepositoryConnections", params)).body).toEqual({
      connections: [{ id, name: "supabase", on: false }],
    });
    expect((await world.call("setRepositoryConnections", params, { connectionIds: [id] })).body).toEqual({
      connections: [{ id, name: "supabase", on: true }],
    });
    expect((await world.call("setRepositoryConnections", params, { connectionIds: [randomUUID()] })).status).toBe(404);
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

test("removing a repository switches its connections off, so adding it again starts with none", async () => {
  const world = setup();

  try {
    const { id } = (await world.call("addConnection", {}, input)).body.connection;
    await world.call("setRepositoryConnections", params, { connectionIds: [id] });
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
