import { describe, expect, it } from "vitest";
import { pagesRoute } from "./pages.route.ts";

describe("GET /privacy and /support", () => {
  it.each(["/privacy", "/support"])("%s answers 200 HTML that caches for five minutes", async (path) => {
    const res = await pagesRoute.request(path, {}, {});
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(await res.text()).toMatch(/^<!doctype html>/i);
  });

  it("shows SUPPORT_EMAIL escaped on the support page", async () => {
    const res = await pagesRoute.request("/support", {}, { SUPPORT_EMAIL: "a&b@x.y" });
    const html = await res.text();
    expect(html).toContain("a&amp;b@x.y");
    expect(html).not.toContain("a&b@x.y");
  });

  it("falls back to the app's settings without SUPPORT_EMAIL", async () => {
    const res = await pagesRoute.request("/support", {}, {});
    expect(await res.text()).toContain("Write to us through the app's settings");
  });
});
