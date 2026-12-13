import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { projectRef, supabaseTools, supabaseUrl } from "../src/gateway/supabase.ts";
import { ConnectionExistsError, ConnectionStore } from "../src/storage/connections.ts";

const key = randomBytes(32);
const ref = "a".repeat(20);
const token = "sbp_secret_token_value";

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
    const added = store.add({ name: "supabase", projectRef: ref, token });

    expect(added).toMatchObject({ name: "supabase", projectRef: ref, hint: "alue" });
    expect(store.list()).toEqual([added]);
    expect(JSON.stringify(store.list())).not.toContain(token);
    expect(store.secret("supabase")).toEqual({ projectRef: ref, token });
    expect(store.secret("other")).toBeNull();
    expect(() => store.add({ name: "supabase", projectRef: ref, token })).toThrow(ConnectionExistsError);
  }));

test("nothing is on for a repository until it is switched on, and removing a connection switches it off", () =>
  withStore((store) => {
    const { id } = store.add({ name: "supabase", projectRef: ref, token });

    expect(store.forRepository("repo")).toEqual([]);
    store.setForRepository("repo", [id]);
    expect(store.forRepository("repo").map((item) => item.name)).toEqual(["supabase"]);
    expect(() => store.setForRepository("repo", ["00000000-0000-4000-8000-000000000000"])).toThrow();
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

test("a project reference cannot change the address's other settings", () => {
  for (const bad of ["abc&read_only=false", `${"a".repeat(20)}/x`, `${"a".repeat(20)}?b`, "short", "A".repeat(20)]) {
    expect(projectRef.safeParse(bad).success, bad).toBe(false);
  }
  expect(supabaseUrl(ref)).toBe(`https://mcp.supabase.com/mcp?project_ref=${ref}&read_only=true`);
  expect(supabaseTools.has("execute_sql")).toBe(true);
  expect(supabaseTools.has("apply_migration")).toBe(false);
});
