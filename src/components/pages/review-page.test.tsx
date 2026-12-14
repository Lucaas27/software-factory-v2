import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { approveJob, redeliverJob, sendBackJob } from "../dashboard/api";
import { approveLabel, ReasonList } from "./review-page";

const job = { id: "c73e536e-4e16-4328-8ea4-ad5bf3dfc478", version: 3 };

afterEach(() => {
  vi.unstubAllGlobals();
});

it("offers to try delivery again only where delivery failed", () => {
  const reasons = (redeliver: boolean) => [
    { kind: "delivery_failed" as const, tone: "attention" as const, title: "Reason", detail: null, redeliver },
  ];

  expect(renderToStaticMarkup(<ReasonList reasons={reasons(true)} onRedeliver={() => {}} />)).toContain(
    "Try delivery again",
  );
  expect(renderToStaticMarkup(<ReasonList reasons={reasons(false)} onRedeliver={() => {}} />)).not.toContain(
    "Try delivery again",
  );
});

it("sends the request to deliver again, and to start over when sending back", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ job: {} }));
  vi.stubGlobal("fetch", fetch);

  await redeliverJob(job);
  await sendBackJob(job, "Use blue.");
  await sendBackJob(job, "Use blue.", { startOver: true });

  expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(String(init.body))])).toEqual([
    [`/api/v1/jobs/${job.id}/redeliver`, { version: 3 }],
    [`/api/v1/jobs/${job.id}/rework`, { version: 3, feedback: "Use blue." }],
    [`/api/v1/jobs/${job.id}/rework`, { version: 3, feedback: "Use blue.", startOver: true }],
  ]);
});

it("asks for the approved pull request to be merged", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ job: {} }));
  vi.stubGlobal("fetch", fetch);

  await approveJob(job);

  expect(fetch.mock.calls[0]![0]).toBe(`/api/v1/jobs/${job.id}/approve`);
  expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({ version: 3 });
});

it("does not offer to mark done until it knows whether that would merge, or while a merge is waiting", () => {
  expect(approveLabel(undefined)).toEqual({ text: "Approve", disabled: true });
  expect(approveLabel({ mergeable: true })).toEqual({ text: "Approve and merge", disabled: false });
  expect(approveLabel({ merging: true })).toEqual({ text: "Merging once checks pass", disabled: true });
  expect(approveLabel({})).toEqual({ text: "Approve and mark done", disabled: false });
});
