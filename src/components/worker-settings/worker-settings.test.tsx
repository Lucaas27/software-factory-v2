import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { enrollWorker, getSettings, listWorkers, revokeWorker, SettingsApiError, saveSettings } from "./api";
import { EnrollmentToken, WorkerRow } from "./worker-display";
import { WorkerSettings } from "./worker-settings";

const worker = {
  id: "worker 1",
  name: "Builder",
  providers: ["codex"],
  status: "pending",
  enrollmentExpiresAt: 12345,
};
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
  it("requests cursor pages without caching and rejects malformed or repeated cursors", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ workers: [worker], nextCursor: "a+b" }))
      .mockResolvedValueOnce(Response.json({ workers: [], nextCursor: "a+b" }))
      .mockResolvedValueOnce(Response.json({ workers: [worker], nextCursor: "" }));

    vi.stubGlobal("fetch", fetch);

    expect(await listWorkers()).toEqual({ workers: [worker], nextCursor: "a+b" });
    await expect(listWorkers("a+b")).rejects.toBeInstanceOf(SettingsApiError);
    await expect(listWorkers()).rejects.toBeInstanceOf(SettingsApiError);
    expect(fetch.mock.calls[0][0]).toBe("/api/v1/workers?limit=100");
    expect(fetch.mock.calls[1][0]).toBe("/api/v1/workers?limit=100&cursor=a%2Bb");
    expect(fetch.mock.calls[0][1]).toMatchObject({
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
    });
  });

  it("enrolls and revokes through same-origin requests without retaining the token", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ worker, token: "secret", expiresAt: 456 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    vi.stubGlobal("fetch", fetch);

    expect(await enrollWorker("Builder", ["codex"])).toMatchObject({ token: "secret", expiresAt: 456 });
    await revokeWorker(worker.id);
    expect(fetch.mock.calls[0][0]).toBe("/api/v1/workers/enrollments");
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ name: "Builder", providers: ["codex"] });
    expect(fetch.mock.calls[1][0]).toBe("/api/v1/workers/worker%201");
    expect(fetch.mock.calls[1][1]).toMatchObject({ method: "DELETE", credentials: "same-origin" });
  });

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
      .mockRejectedValueOnce(new Error("secret"))
      .mockResolvedValueOnce(Response.json({ settings: { ...settings, deliveryMode: "automatic" } }));

    vi.stubGlobal("fetch", fetch);

    await expect(getSettings()).rejects.toThrow("Your session cannot access");
    await expect(enrollWorker("Builder", ["codex"])).rejects.toThrow("The request could not be completed.");
    await expect(getSettings()).rejects.toBeInstanceOf(SettingsApiError);
  });
});

it("renders labelled enrollment controls and explains manual execution", () => {
  const html = renderToStaticMarkup(<WorkerSettings />);

  expect(html).toContain('id="execution-settings"');
  expect(html).toContain('id="workers"');
  expect(html).toContain("Execution settings");
  expect(html).toContain("They apply to attempts claimed from now on");
  expect(html).toContain("Choose no providers to pause new claims");
  expect(html).toContain("Worker name");
  expect(html).toContain("Worker providers (select at least one)");
  expect(html).toContain("Create enrollment");
  expect(html).not.toContain("No workers found");
});

it("leaves out worker enrollment when the server has its own worker", () => {
  const html = renderToStaticMarkup(<WorkerSettings showWorkers={false} />);

  expect(html).toContain("Execution settings");
  expect(html).not.toContain('id="workers"');
  expect(html).not.toContain("Create enrollment");
});

it("only offers the destructive confirmation after selecting a worker", () => {
  const props = {
    worker: { ...worker, providers: ["codex" as const], status: "pending" as const },
    revoking: false,
    confirmButton: { current: null },
    onSelect: () => {},
    onConfirm: () => {},
    onCancel: () => {},
  };

  expect(renderToStaticMarkup(<WorkerRow {...props} confirming={false} />)).not.toContain("Confirm revoke");
  const confirmation = renderToStaticMarkup(<WorkerRow {...props} confirming />);

  expect(confirmation).toContain("Confirm revoke Builder");
  expect(confirmation).toContain("Cancel");
  const revoked = renderToStaticMarkup(
    <WorkerRow {...props} confirming worker={{ ...props.worker, status: "revoked" }} />,
  );

  expect(revoked).not.toContain("Confirm revoke");
  expect(revoked).not.toContain("Revoke Builder");
});

it("shows one-time token handling guidance without persisting it", () => {
  const html = renderToStaticMarkup(<EnrollmentToken value="secret" expiresAt={12345} onDismiss={() => {}} />);

  expect(html).toContain("shown only once");
  expect(html).toContain("Transfer this token securely");
  expect(html).toContain("cannot be recovered");
  expect(html).toContain("Dismiss token");
  expect(html).toContain("secret");
});
