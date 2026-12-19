import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "./index.ts";

describe("worker", () => {
  it("serves /health", async () => {
    const res = await exports.default.fetch("http://localhost/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("ships with sign-in switched off", async () => {
    const res = await exports.default.fetch("http://localhost/api/auth/get-session");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "sign_in_is_off" });
  });

  it("serves /support with the SUPPORT_EMAIL it is given", async () => {
    const res = await worker.fetch(new Request("http://localhost/support"), {
      ...env,
      SUPPORT_EMAIL: "help@example.org",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("help@example.org");
  });
});
