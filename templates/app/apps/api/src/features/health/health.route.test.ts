import { describe, expect, it } from "vitest";
import { healthRoute } from "./health.route.ts";

describe("GET /health", () => {
  it("answers 200 with ok: true", async () => {
    const res = await healthRoute.request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
