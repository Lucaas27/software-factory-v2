import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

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
});
