import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import type { AdminAction, Dependencies } from "../src/server/admin/types.ts";

function api(owner: string | null = null) {
  let saved = owner;
  const handle = createAdminApi({
    auth: { authenticate: () => true, hasTrustedOrigin: () => true },
    slack: {
      owner: () => saved,
      setOwner: (next: string | null) => {
        saved = next;
      },
      problem: () => null,
      test: async () => "invalid_auth",
    },
  } as unknown as Dependencies);
  const call = (action: AdminAction, method: string, body?: unknown) =>
    handle(
      action,
      new Request("http://localhost/api", {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      }),
    );

  return { call, owner: () => saved };
}

test("the owner is read, set and cleared", async () => {
  const f = api();
  expect(await (await f.call("getSlack", "GET")).json()).toEqual({ owner: null, problem: null });
  expect((await f.call("setSlack", "PUT", { owner: "U0ABC1234" })).status).toBe(200);
  expect(f.owner()).toBe("U0ABC1234");
  expect((await f.call("setSlack", "PUT", { owner: null })).status).toBe(200);
  expect(f.owner()).toBeNull();
});

test.each(["me", "<@U0ABC1234>", "C0ABC1234"])("%s is not a member ID", async (owner) => {
  const f = api();
  expect((await f.call("setSlack", "PUT", { owner })).status).toBe(400);
  expect(f.owner()).toBeNull();
});

test("a test message answers with what is wrong", async () => {
  const f = api();
  expect(await (await f.call("testSlack", "POST")).json()).toEqual({ problem: "invalid_auth" });
});
