import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import { JobBoard, JobList } from "../src/components/work/job-board";
import type { Job } from "../src/jobs/model.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

afterEach(cleanLead);

test("a job was last updated by its newest change or progress note", () => {
  const f = openLead();
  const { id, createdAt } = f.job();
  expect(f.jobs.updatedTimes([id])).toEqual(new Map([[id, createdAt]]));

  f.db
    .prepare(
      "INSERT INTO job_events (job_id, sequence, type, data, created_at) VALUES (?, 90, 'state_changed', '{}', ?)",
    )
    .run(id, "2030-01-01T10:00:00.000Z");
  expect(f.jobs.updatedTimes([id]).get(id)).toBe("2030-01-01T10:00:00.000Z");

  f.db
    .prepare(
      "INSERT INTO job_notes (job_id, generation, source, text, created_at) VALUES (?, 1, 'agent', 'Running tests', ?)",
    )
    .run(id, Date.parse("2030-01-01T11:00:00Z"));
  expect(f.jobs.updatedTimes([id]).get(id)).toBe("2030-01-01T11:00:00.000Z");
});

const hours = (count: number) => new Date(Date.now() - count * 3_600_000).toISOString();
const job: Job = {
  id: "c73e536e-4e16-4328-8ea4-ad5bf3dfc478",
  number: 12,
  repositoryId: "r",
  title: "Add a basket",
  description: "",
  provider: "claude",
  workerId: null,
  changeType: "feat",
  state: "ready",
  version: 3,
  createdAt: hours(31),
  updatedAt: hours(2),
};
const nothing = async () => {};

test("a card on the board says when the job was created and last updated", () => {
  const board = renderToStaticMarkup(
    <JobBoard jobs={[job]} repositories={[]} showRepository={false} onOpen={() => {}} onRefresh={nothing} />,
  );
  expect(board).toContain("created 31h ago");
  expect(board).toContain("updated 2h ago");
});

test("the list has a column for it", () => {
  const list = renderToStaticMarkup(<JobList jobs={[job]} repositories={[]} onOpen={() => {}} />);
  expect(list).toContain("Updated");
  expect(list).toContain("2h ago");
});

test("the store says whether the lead is about to look at a job, or is looking at it", () => {
  const f = openLead();
  const { id } = f.job();
  const generation = f.delivered(id);
  expect(f.jobs.leadActivity([id])).toEqual(new Map());
  const run = f.lead.queueRun({
    subject: { jobId: id },
    kind: "review",
    version: f.jobs.get(id)!.version,
    generation,
    headSha: "a".repeat(40),
    material: { title: "t", small: false, sections: [] },
  })!;
  expect(f.jobs.leadActivity([id])).toEqual(new Map([[id, "queued"]]));
  f.db.prepare("UPDATE jobs SET state = 'working' WHERE id = ?").run(f.lead.run(run)!.jobId);
  expect(f.jobs.leadActivity([id])).toEqual(new Map([[id, "running"]]));
  f.lead.settleRun(run, "applied", "merge");
  expect(f.jobs.leadActivity([id])).toEqual(new Map());
});

test.each([
  ["an agent building", { state: "working" }, "Agent is working"],
  ["work being checked", { state: "verifying" }, "Checking the work"],
  ["the lead looking at it", { leadRun: "running" }, "Lead is working on this"],
  ["the lead about to look", { leadRun: "queued" }, "Lead will look at this shortly"],
  ["a merge waiting for checks", { mergePending: true }, "Waiting for checks to merge"],
] as const)("a spinner shows %s", (_name, over, words) => {
  const board = renderToStaticMarkup(
    <JobBoard
      jobs={[{ ...job, ...over }]}
      repositories={[]}
      showRepository={false}
      onOpen={() => {}}
      onRefresh={nothing}
    />,
  );
  expect(board).toContain(words);
  expect(board).toContain("animate-spin");
});

test.each(["ready", "failed", "done"] as const)("no spinner on a %s job when nothing is running", (state) => {
  const board = renderToStaticMarkup(
    <JobBoard
      jobs={[{ ...job, state }]}
      repositories={[]}
      showRepository={false}
      onOpen={() => {}}
      onRefresh={nothing}
    />,
  );
  expect(board).not.toContain("animate-spin");
});
