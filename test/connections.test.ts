import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { supabaseTools } from "../src/gateway/supabase.ts";
import { seal } from "../src/secrets/crypto.ts";
import { ConnectionExistsError, ConnectionStore, connectionInput, usableTools } from "../src/storage/connections.ts";
import { migrations } from "../src/storage/migrations/index.ts";
import { SignInStore } from "../src/storage/sign-ins.ts";

const key = randomBytes(32);
const ref = "a".repeat(20);
const address = `https://mcp.supabase.com/mcp?project_ref=${ref}`;
const reading = `${address}&read_only=true`;
const client = {
  issuer: "https://api.supabase.com",
  authorizationEndpoint: "https://api.supabase.com/a",
  tokenEndpoint: "https://api.supabase.com/t",
  resource: address,
  scope: null,
  clientId: "factory",
  clientSecret: null,
  authMethod: "none" as const,
  redirectUri: "https://factory.example/callback",
  issParameter: true,
};
const token = "sbp_secret_token_value";

const tool = (name: string) => ({ name, description: "", readOnly: false });

function withStore(run: (store: ConnectionStore, path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "factory-connections-"));
  const path = join(dir, "factory.sqlite");
  const store = new ConnectionStore(path, { secretKey: key });
  try {
    run(store, path);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a saved connection lists without its token, which only the gateway can read back", () =>
  withStore((store) => {
    const added = store.add({ name: "supabase", url: address, token });

    expect(added).toMatchObject({
      name: "supabase",
      url: address,
      supabase: true,
      auth: "token",
      allowChanges: false,
      tools: [],
      hint: "alue",
    });
    expect(store.list()).toEqual([added]);
    expect(JSON.stringify(store.list())).not.toContain(token);
    expect(store.secret("supabase")).toEqual({ url: reading, token });
    expect(store.secret("other")).toBeNull();
    expect(() => store.add({ name: "supabase", url: address, token })).toThrow(ConnectionExistsError);
  }));

test("nothing is on for a repository until it is switched on, and removing a connection switches it off", () =>
  withStore((store) => {
    const { id } = store.add({ name: "supabase", url: address, token });

    expect(store.forRepository("repo")).toEqual([]);
    store.saveTools(id, [tool("list_tables"), tool("execute_sql")]);
    store.setForRepository("repo", [{ connectionId: id, tools: ["list_tables", "not_a_tool"] }]);
    expect(store.forRepository("repo")).toMatchObject([{ name: "supabase", allowed: ["list_tables"] }]);
    expect(() =>
      store.setForRepository("repo", [{ connectionId: "00000000-0000-4000-8000-000000000000", tools: ["x"] }]),
    ).toThrow();
    store.setForRepository("repo", [{ connectionId: id, tools: [] }]);
    expect(store.forRepository("repo")).toEqual([]);
    store.setForRepository("repo", [{ connectionId: id, tools: ["execute_sql"] }]);
    store.remove(id);
    expect(store.forRepository("repo")).toEqual([]);
    expect(store.secret("supabase")).toBeNull();
  }));

test("calls are kept newest first, and only the last 5,000", () =>
  withStore((store) => {
    const call = (tool: string) =>
      store.logCall({ jobId: "job", generation: 1, connection: "supabase", tool, status: "ok" });
    call("first");
    for (let index = 0; index < 5_000; index++) {
      call("list_tables");
    }
    call("last");

    expect(store.calls("job")[0]).toMatchObject({ tool: "last", connection: "supabase", status: "ok" });
    // All of one attempt's calls are shown, so a burst cannot push an earlier one out of sight.
    expect(store.calls("job")).toHaveLength(1_000);
    expect(store.callCount()).toBe(5_000);
  }));

test("a Supabase address is asked to be read-only whatever was typed into it", () =>
  withStore((store) => {
    const typed = `${address}&read_only=false&read_only=0`;
    const { id } = store.add({ name: "db", url: typed, token });

    expect(store.secret("db")?.url).toBe(reading);
    store.setAllowChanges(id, true);
    expect(store.secret("db")?.url).toBe(address);
    // A dot after the host is the same server.
    store.add({ name: "dotted", url: address.replace(".com/", ".com./"), token });
    expect(store.secret("dotted")?.url).toContain("read_only=true");
  }));

test("the address kept and shown is the one the factory decides read-only for", () =>
  withStore((store) => {
    const added = store.add({ name: "db", url: `${address}&read_only=false`, token });

    expect(added.url).toBe(address);
  }));

test("a Supabase address without one project, from before that was asked, is not called", () =>
  withStore((store, path) => {
    store.add({ name: "db", url: address, token });
    const db = new DatabaseSync(path);
    db.exec("UPDATE mcp_connections SET url = 'https://mcp.supabase.com/mcp'");
    db.close();

    expect(() => store.secret("db")).toThrow(/project_ref/);
  }));

test("going back to reading only ends a browser sign-in, which could write", () =>
  withStore((store, path) => {
    const signIns = new SignInStore(path, { secretKey: key });
    const { id } = store.add({ name: "db", url: address });
    store.setAllowChanges(id, true);
    signIns.saveSignIn(id, client, { access: "a", refresh: "r", expiresAt: 0 });
    store.setAllowChanges(id, false);

    expect(store.get(id)).toMatchObject({ auth: "none", allowChanges: false });
    expect(signIns.tokens(id)).toBeNull();
    signIns.close();
  }));

test("a Supabase address names one project", () => {
  const base = "https://mcp.supabase.com/mcp";

  for (const url of [
    base,
    `${base}?project_ref=`,
    `${base}?project_ref=short`,
    `${address}&project_ref=${"b".repeat(20)}`,
  ]) {
    expect(connectionInput.safeParse({ name: "db", url }).success, url).toBe(false);
  }
});

test("any server is an https address, with a token or without one", () =>
  withStore((store) => {
    const open = store.add({ name: "docs", url: "https://docs.example.com/mcp" });

    expect(open).toMatchObject({ supabase: false, auth: "none", hint: "", url: "https://docs.example.com/mcp" });
    expect(store.secret("docs")).toEqual({ url: "https://docs.example.com/mcp", token: null });
    store.add({ name: "keyed", url: "https://api.example.com/mcp", token });
    expect(store.secret("keyed")?.token).toBe(token);
    for (const url of ["http://a.example.com", "https://u:p@example.com", "https://127.0.0.1/mcp", "ftp://x", "nope"]) {
      expect(connectionInput.safeParse({ name: "bad", url }).success, url).toBe(false);
    }
  }));

test("a Supabase project stays read-only until changes are allowed, whatever is ticked", () =>
  withStore((store) => {
    const { id } = store.add({ name: "supabase", url: address, token });
    store.saveTools(id, [tool("list_tables"), tool("apply_migration")]);
    store.setForRepository("repo", [{ connectionId: id, tools: ["list_tables", "apply_migration"] }]);

    expect([...usableTools(store.forRepository("repo")[0]!)]).toEqual(["list_tables"]);
    store.setAllowChanges(id, true);
    expect(store.secret("supabase")?.url).toBe(`https://mcp.supabase.com/mcp?project_ref=${ref}`);
    store.setForRepository("repo", [{ connectionId: id, tools: ["list_tables", "apply_migration"] }]);
    expect([...usableTools(store.forRepository("repo")[0]!)]).toEqual(["list_tables", "apply_migration"]);
  }));

test("allowing changes unticks every repository, so nothing ticked for reading can write by itself", () =>
  withStore((store) => {
    const { id } = store.add({ name: "supabase", url: address, token });
    store.saveTools(id, [tool("execute_sql")]);
    for (const repository of ["one", "two"]) {
      store.setForRepository(repository, [{ connectionId: id, tools: ["execute_sql"] }]);
    }
    store.setAllowChanges(id, true);

    expect([...store.forRepository("one"), ...store.forRepository("two")]).toEqual([]);
    // Not marked as only reading until the server has been asked again.
    expect(store.get(id).tools.map((item) => item.readOnly)).toEqual([false]);

    // Saying the same again takes nothing away.
    store.setForRepository("one", [{ connectionId: id, tools: ["execute_sql"] }]);
    store.setAllowChanges(id, true);
    expect(store.forRepository("one")[0]!.allowed).toEqual(["execute_sql"]);
  }));

test("only a Supabase connection can be told to allow changes", () =>
  withStore((store) => {
    const { id } = store.add({ name: "docs", url: "https://docs.example.com/mcp" });

    expect(() => store.setAllowChanges(id, true)).toThrow("Connection not found");
  }));

test("a tool the server no longer offers is unticked, and stays so if it comes back", () =>
  withStore((store) => {
    const { id } = store.add({ name: "docs", url: "https://docs.example.com/mcp" });
    store.saveTools(id, [tool("read"), tool("run")]);
    store.setForRepository("one", [{ connectionId: id, tools: ["read", "run"] }]);
    store.setForRepository("two", [{ connectionId: id, tools: ["run"] }]);
    store.saveTools(id, [tool("read")]);
    store.saveTools(id, [tool("read"), tool("run")]);

    expect(store.forRepository("one")[0]!.allowed).toEqual(["read"]);
    expect(store.forRepository("two")).toEqual([]);
  }));

test("a connection and its choices from before this version keep working, with the reading tools", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-upgrade-"));
  const path = join(dir, "factory.sqlite");

  try {
    const db = new DatabaseSync(path);
    for (const migration of migrations.slice(0, 48)) {
      migration.up(db);
    }
    db.exec("PRAGMA user_version = 48");
    const id = "11111111-1111-4111-8111-111111111111";
    db.prepare("INSERT INTO mcp_connections VALUES (?, 'supabase', ?, ?, 'alue', 1)").run(
      id,
      ref,
      seal(key, token, `connection:${id}`),
    );
    db.prepare("INSERT INTO repository_connections VALUES ('repo', ?)").run(id);
    db.close();

    const store = new ConnectionStore(path, { secretKey: key });
    try {
      const [found] = store.forRepository("repo");
      expect(found).toMatchObject({ supabase: true, url: address, auth: "token", allowChanges: false });
      expect(new Set(found!.allowed)).toEqual(supabaseTools);
      expect(found!.tools.every((item) => item.readOnly)).toBe(true);
      expect(store.secret("supabase")).toEqual({ url: reading, token });
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["shell", "write", "read", "url", "memory", "github-mcp-server", "githubiq"])(
  "a connection cannot be called %s, which already means something to an agent",
  (name) => {
    expect(connectionInput.safeParse({ name, url: "https://mcp.example.com/mcp" }).success).toBe(false);
  },
);
