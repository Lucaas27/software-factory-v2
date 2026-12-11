import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { JobBoard, JobList } from "../src/components/work/job-board";
import { stageOf } from "../src/components/work/stages";

const base = {
  repositoryId: "repo",
  description: "",
  provider: "claude" as const,
  workerId: null,
  changeType: "chore" as const,
  version: 1,
  createdAt: "2026-12-10T10:00:00.000Z",
};
const common = { repositories: [], showRepository: false, onOpen: () => {}, onRefresh: async () => {} };

describe("work board", () => {
  it("shows what a job is still waiting for, and nothing when it waits for nothing", () => {
    const job = {
      ...base,
      id: "11111111-1111-4111-8111-111111111111",
      title: "Second",
      state: "queued" as const,
      number: 8,
      waitsFor: [{ id: "22222222-2222-4222-8222-222222222222", number: 7, title: "First", state: "working" as const }],
    };
    const free = { ...job, id: "33333333-3333-4333-8333-333333333333", title: "Free", waitsFor: [] };
    const output = renderToStaticMarkup(<JobBoard {...common} jobs={[job, free]} />);

    expect(output).toContain("Waits for #7");
    expect(output).not.toContain("First");
    expect(output).toContain("#8");
    expect(output.match(/Waits for/g)).toHaveLength(1);
  });

  it("puts jobs in six stages, shows held jobs in Plan with Release, and lists failures apart", () => {
    const jobs = [
      { ...base, id: "a", title: "Held one", state: "queued" as const, held: true },
      { ...base, id: "b", title: "Open one", state: "queued" as const, held: false },
      { ...base, id: "c", title: "Broken one", state: "failed" as const },
    ];
    const output = renderToStaticMarkup(<JobBoard {...common} jobs={jobs} />);

    for (const label of ["Plan", "Queued", "Run", "Check", "Review", "Done"]) {
      expect(output).toContain(`aria-label="${label}"`);
    }
    expect(output).toContain("Needs attention");
    expect(output.match(/Held until you release it/g)).toHaveLength(1);
    expect(output).toContain("Release");
    // Only a job still in Plan can be deleted.
    expect(output.match(/aria-label="Delete job /g)).toHaveLength(1);
    expect(stageOf(jobs[0])).toBe("plan");
    expect(stageOf(jobs[1])).toBe("queued");
    expect(stageOf(jobs[2])).toBeNull();
  });

  it("lists every job with its state in the list layout", () => {
    const jobs = [
      { ...base, id: "a", title: "Held one", state: "queued" as const, held: true },
      { ...base, id: "c", title: "Broken one", state: "failed" as const },
    ];
    const output = renderToStaticMarkup(<JobList jobs={jobs} repositories={[]} onOpen={() => {}} />);

    expect(output).toContain("Held one");
    expect(output).toContain(">held<");
    expect(output).toContain(">failed<");
  });
});
