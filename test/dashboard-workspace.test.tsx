import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { JobWorkspace } from "../src/components/dashboard/job-workspace";

const common = {
  view: "list" as const,
  jobs: [],
  repositories: [],
  loaded: false,
  loading: false,
  error: null,
  hasMore: false,
  onLoadMore: () => {},
  onRetry: () => {},
  onRefresh: async () => {},
};

describe("job workspace states", () => {
  it("distinguishes loading, failure, and a successfully empty list", () => {
    const loading = renderToStaticMarkup(<JobWorkspace {...common} loading />);
    const failed = renderToStaticMarkup(<JobWorkspace {...common} error="Please try again." />);
    const empty = renderToStaticMarkup(<JobWorkspace {...common} loaded />);
    expect(loading).toContain("Loading jobs");
    expect(loading).not.toContain("No jobs in the loaded results");
    expect(failed).toContain("Could not load jobs");
    expect(failed).not.toContain("No jobs in the loaded results");
    expect(empty).toContain("No jobs in the loaded results");
  });

  it("identifies partial pages and offers a load-more action", () => {
    const output = renderToStaticMarkup(<JobWorkspace {...common} loaded hasMore />);
    expect(output).toContain("more available");
    expect(output).toContain("Load more jobs");
  });

  it("shows what a job is still waiting for in both layouts, and nothing when it waits for nothing", () => {
    const job = {
      id: "11111111-1111-4111-8111-111111111111",
      repositoryId: "repo",
      title: "Second",
      description: "",
      provider: "claude" as const,
      workerId: null,
      changeType: "chore" as const,
      state: "queued" as const,
      version: 1,
      createdAt: "2026-12-10T10:00:00.000Z",
      waitsFor: [{ id: "22222222-2222-4222-8222-222222222222", title: "First", state: "working" as const }],
    };
    const free = { ...job, id: "33333333-3333-4333-8333-333333333333", title: "Free", waitsFor: [] };

    for (const view of ["list", "board"] as const) {
      const output = renderToStaticMarkup(<JobWorkspace {...common} view={view} loaded jobs={[job, free]} />);
      expect(output).toContain("Waits for First (working)");
      expect(output.match(/Waits for/g)).toHaveLength(1);
    }
  });
});
