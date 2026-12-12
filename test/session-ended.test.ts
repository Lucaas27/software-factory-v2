import { afterEach, describe, expect, it, vi } from "vitest";
import { listJobs } from "../src/components/dashboard/api";
import { getSettings, saveSettings } from "../src/components/worker-settings/api";

function browser() {
  const values = new Map<string, string>();
  const reload = vi.fn();
  vi.stubGlobal("window", {
    location: { reload },
    sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });

  return reload;
}

const unauthorized = () => new Response(null, { status: 401 });
/** What a browser returns for a redirect it was told not to follow. */
const redirected = () => ({ type: "opaqueredirect", ok: false, status: 0 }) as Response;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("an ended session", () => {
  it("reloads the page so that sign-in is shown", async () => {
    const reload = browser();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => unauthorized()),
    );

    await expect(listJobs()).rejects.toMatchObject({ status: 401 });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads once a minute at most", async () => {
    vi.useFakeTimers();
    const reload = browser();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => unauthorized()),
    );

    await expect(listJobs()).rejects.toBeDefined();
    await expect(getSettings()).rejects.toBeDefined();
    expect(reload).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_000);
    await expect(getSettings()).rejects.toBeDefined();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("reloads when the proxy in front of the factory asks for sign-in again", async () => {
    const reload = browser();
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("redirect")).mockResolvedValueOnce(redirected());
    vi.stubGlobal("fetch", fetchMock);

    await expect(listJobs()).rejects.toMatchObject({ status: null });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("sends nothing more after a save that failed, so that only the person retries it", async () => {
    const reload = browser();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(saveSettings({ version: 1, maxConcurrent: 1, enabledProviders: [] })).rejects.toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it("stays on the page when the server cannot be reached", async () => {
    const reload = browser();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));

    await expect(listJobs()).rejects.toMatchObject({ status: null });
    expect(reload).not.toHaveBeenCalled();
  });

  it("stays on the page when only this request is refused", async () => {
    const reload = browser();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 403 })));

    await expect(listJobs()).rejects.toMatchObject({ status: 403 });
    expect(reload).not.toHaveBeenCalled();
  });
});
