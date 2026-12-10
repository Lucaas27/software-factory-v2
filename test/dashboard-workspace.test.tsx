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
});
