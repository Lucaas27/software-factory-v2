import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardApiError } from "../src/components/dashboard/api";
import {
  JOB_POLL_INTERVAL_MS,
  type LiveJob,
  selectLiveJobs,
  startLiveJobs,
} from "../src/components/dashboard/live-jobs";
import { reloadPages } from "../src/components/dashboard/use-pages";

class FakeSource {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { lastEventId: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onend: ((event: { data: string }) => void) | null = null;
  close = vi.fn();

  addEventListener(name: string, handler: (event: { data: string }) => void) {
    if (name === "end") {
      this.onend = handler;
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function setup(checkAccess: () => Promise<unknown> = async () => {}) {
  const sources: FakeSource[] = [];
  const urls: string[] = [];
  const refresh = vi.fn();
  const onStatus = vi.fn();
  const onAccessDenied = vi.fn();
  const stop = startLiveJobs({
    jobs: Array.from({ length: 10 }, (_, index) => ({
      id: `job-${index}`,
      version: index,
      state: "queued" as const,
    })),
    open: (url) => {
      urls.push(url);
      const source = new FakeSource();
      sources.push(source);
      return source as unknown as EventSource;
    },
    refresh,
    checkAccess,
    onStatus,
    onAccessDenied,
  });
  return { sources, urls, refresh, onStatus, onAccessDenied, stop };
}

describe("bounded live job updates", () => {
  it("prioritizes active states in loaded order and fills spare slots without reordering others", () => {
    const jobs: LiveJob[] = [
      { id: "done", version: 1, state: "done" },
      { id: "failed", version: 2, state: "failed" },
      { id: "queued", version: 3, state: "queued" },
      { id: "claimed", version: 4, state: "claimed" },
      { id: "working", version: 5, state: "working" },
      { id: "waiting", version: 6, state: "waiting" },
      { id: "verifying", version: 7, state: "verifying" },
    ];
    expect(selectLiveJobs(jobs).map((job) => job.id)).toEqual(["queued", "claimed", "working", "waiting"]);
    expect(selectLiveJobs([jobs[0], jobs[1], jobs[6]]).map((job) => job.id)).toEqual(["verifying", "done", "failed"]);
    expect(jobs[0].id).toBe("done");
  });

  it("streams only four jobs, debounces events, polls all pages, and cleans up", () => {
    const { sources, urls, refresh, stop } = setup();
    expect(sources).toHaveLength(4);
    expect(urls[1]).toBe("/api/v1/jobs/job-1/events?after=1");
    sources[0].onmessage?.({ lastEventId: "2" });
    sources[1].onmessage?.({ lastEventId: "3" });
    vi.advanceTimersByTime(500);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(JOB_POLL_INTERVAL_MS - 500);
    expect(refresh).toHaveBeenCalledTimes(2);
    sources[0].onmessage?.({ lastEventId: "4" });
    stop();
    expect(sources.every((source) => source.close.mock.calls.length === 1)).toBe(true);
    vi.advanceTimersByTime(JOB_POLL_INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps retryable streams and closes terminal streams without reconnecting them", () => {
    const { sources, urls, onStatus, stop } = setup();
    sources[0].onend?.({ data: JSON.stringify({ reason: "lifetime", retry: true }) });
    expect(sources[0].close).not.toHaveBeenCalled();
    expect(onStatus).toHaveBeenLastCalledWith("reconnecting", 4);
    sources[1].onend?.({ data: JSON.stringify({ reason: "internal", retry: false }) });
    expect(sources[1].close).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(JOB_POLL_INTERVAL_MS * 2);
    expect(urls).toHaveLength(4);
    stop();
  });

  it("reopens a closed error stream with its latest cursor", () => {
    const { sources, urls, stop } = setup();
    sources[0].onmessage?.({ lastEventId: "7" });
    sources[0].readyState = 2;
    sources[0].onerror?.();
    vi.advanceTimersByTime(JOB_POLL_INTERVAL_MS);
    expect(urls[4]).toBe("/api/v1/jobs/job-0/events?after=7");
    stop();
  });

  it("closes every stream and stops polling after authorization loss", async () => {
    const { sources, refresh, onAccessDenied } = setup(async () => {
      throw new DashboardApiError(401);
    });
    sources[0].onerror?.();
    await vi.waitFor(() => expect(onAccessDenied).toHaveBeenCalledOnce());
    expect(sources.every((source) => source.close.mock.calls.length === 1)).toBe(true);
    vi.advanceTimersByTime(JOB_POLL_INTERVAL_MS);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("honors unauthorized terminal events without probing", () => {
    const { sources, onAccessDenied, refresh } = setup();
    sources[0].onend?.({ data: JSON.stringify({ reason: "unauthorized", retry: false }) });
    expect(onAccessDenied).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(JOB_POLL_INTERVAL_MS);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("refreshing loaded pages", () => {
  it("reloads every previously loaded page using the new cursors", async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({ items: ["first"], nextCursor: "new-cursor" })
      .mockResolvedValueOnce({ items: ["second"], nextCursor: "more" });
    const result = await reloadPages(load, 2);
    expect(load).toHaveBeenNthCalledWith(2, "new-cursor");
    expect(result.page).toEqual({ items: ["first", "second"], nextCursor: "more" });
  });

  it("rejects cursor cycles rather than presenting a partial refresh as complete", async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({ items: [], nextCursor: "a" })
      .mockResolvedValueOnce({ items: [], nextCursor: "b" })
      .mockResolvedValueOnce({ items: [], nextCursor: "a" });
    await expect(reloadPages(load, 3)).rejects.toThrow("repeated page cursor");
  });
});
