import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Job } from "../../jobs/model";
import { getJobHandoff, transitionJob } from "./api";
import { JobActions } from "./job-actions";

const job: Job = {
  id: "c73e536e-4e16-4328-8ea4-ad5bf3dfc478",
  repositoryId: "repository",
  title: "Test job",
  description: "",
  provider: "claude",
  workerId: null,
  changeType: "chore",
  state: "queued",
  version: 3,
  createdAt: "2026-01-01T00:00:00.000Z",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("job actions API", () => {
  it("uses the current version in one same-origin compare-and-set request", async () => {
    const updated = { ...job, state: "stopped" as const, version: 4 };
    const fetch = vi.fn().mockResolvedValue(Response.json({ job: updated }));
    vi.stubGlobal("fetch", fetch);
    await expect(transitionJob(job, "stopped")).resolves.toEqual(updated);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(`/api/v1/jobs/${job.id}/state`);
    expect(fetch.mock.calls[0][1]).toMatchObject({
      method: "PATCH",
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
    });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ version: 3, state: "stopped" });
  });

  it("surfaces version conflicts without retrying an ambiguous mutation", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    await expect(transitionJob(job, "stopped")).rejects.toThrow("Refresh it before trying again");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns only latest-attempt handoff details and validates the expected branch", async () => {
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        handoff: { workerId: "worker-1", generation: 4, branch: `chore/test-job-${job.id.slice(0, 8)}-4` },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    await expect(getJobHandoff(job.id)).resolves.toEqual({
      workerId: "worker-1",
      generation: 4,
      branch: `chore/test-job-${job.id.slice(0, 8)}-4`,
    });
    expect(fetch.mock.calls[0][0]).toBe(`/api/v1/jobs/${job.id}/handoff`);
    expect(fetch.mock.calls[0][1]).toMatchObject({ credentials: "same-origin", cache: "no-store" });
  });
});

describe("job actions component", () => {
  it("shows owner controls and an interrupted-retry safety warning", () => {
    const html = renderToStaticMarkup(<JobActions job={{ ...job, state: "interrupted" }} onRefresh={() => {}} />);
    expect(html).toContain("Retry job");
    expect(html).not.toContain("Stop job");
    expect(html).toContain("verify that its previous worker has stopped");
    expect(html).toContain("uncommitted changes stay on the worker");
    expect(html).toContain("expected name, not proof it exists");
    expect(html).toContain("failed attempts may never create");
  });

  it("offers only stopping for a running job, and nothing for a finished one", () => {
    for (const state of ["claimed", "working", "waiting", "verifying"] as const) {
      const html = renderToStaticMarkup(<JobActions job={{ ...job, state }} onRefresh={() => {}} />);
      expect(html).toContain("Stop job");
      expect(html).not.toContain("Retry job");
      expect(html).not.toContain("Mark done");
    }
    const done = renderToStaticMarkup(<JobActions job={{ ...job, state: "done" }} onRefresh={() => {}} />);
    expect(done).not.toContain("Manual controls");
  });

  it("renders a closed handoff disclosure without requesting handoff data", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    const html = renderToStaticMarkup(<JobActions job={job} onRefresh={() => {}} />);

    expect(html).toContain("<details");
    expect(html).toContain("<summary>Worker handoff</summary>");
    expect(html).not.toContain("Loading worker handoff");
    expect(fetch).not.toHaveBeenCalled();
  });
});
