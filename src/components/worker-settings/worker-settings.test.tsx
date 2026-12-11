import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSettings, SettingsApiError, saveSettings } from "./api";
import { ExecutionSettings } from "./execution-settings";

const settings = {
  version: 1,
  maxConcurrent: 2,
  enabledProviders: ["codex"],
  deliveryMode: "manual",
  maxAttempts: 3,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("worker settings API", () => {
  it("preserves settings version and an empty provider selection, and surfaces conflicts", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ settings }))
      .mockResolvedValueOnce(Response.json({ settings: { ...settings, version: 2, enabledProviders: [] } }))
      .mockResolvedValueOnce(new Response(null, { status: 409 }));

    vi.stubGlobal("fetch", fetch);

    expect(await getSettings()).toEqual(settings);
    expect(await saveSettings({ version: 1, maxConcurrent: 32, enabledProviders: [] })).toMatchObject({
      version: 2,
      enabledProviders: [],
    });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
      version: 1,
      maxConcurrent: 32,
      enabledProviders: [],
    });
    await expect(saveSettings({ version: 1, maxConcurrent: 1, enabledProviders: [] })).rejects.toMatchObject({
      status: 409,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("rejects failed, redirected, or invalid responses without exposing server content", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("secret", { status: 403 }))
      .mockResolvedValueOnce(Response.json({ settings: { ...settings, deliveryMode: "automatic" } }));

    vi.stubGlobal("fetch", fetch);

    await expect(getSettings()).rejects.toThrow("Your session cannot access");
    await expect(getSettings()).rejects.toBeInstanceOf(SettingsApiError);
  });
});

it("explains what the execution settings do", () => {
  const html = renderToStaticMarkup(<ExecutionSettings />);

  expect(html).toContain('id="execution-settings"');
  expect(html).toContain("They apply to attempts claimed from now on");
  expect(html).toContain("Choose no providers to pause new claims");
});
