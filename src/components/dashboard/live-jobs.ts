import type { JobState } from "../../jobs/model";
import { DashboardApiError } from "./api";

export const MAX_JOB_STREAMS = 4;
export const JOB_POLL_INTERVAL_MS = 60_000;

export type LiveJob = { id: string; version: number; state: JobState };
export type LiveStatus = "connecting" | "live" | "reconnecting" | "polling" | "access-denied";

const ACTIVE_STATES: readonly JobState[] = ["queued", "claimed", "working", "waiting", "verifying"];

export function selectLiveJobs(jobs: readonly LiveJob[]): LiveJob[] {
  const active = jobs.filter((job) => ACTIVE_STATES.includes(job.state));
  const remaining = jobs.filter((job) => !ACTIVE_STATES.includes(job.state));
  return [...active, ...remaining].slice(0, MAX_JOB_STREAMS);
}

type Options = {
  jobs: readonly LiveJob[];
  open: (url: string) => EventSource;
  refresh: () => void;
  checkAccess: () => Promise<unknown>;
  onAccessDenied: () => void;
  onStatus: (status: LiveStatus, count: number) => void;
};

type Stream = {
  job: LiveJob;
  source: EventSource | null;
  state: "connecting" | "live" | "reconnecting" | "closed";
  cursor: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
};

export function startLiveJobs(options: Options): () => void {
  const streams: Stream[] = selectLiveJobs(options.jobs).map((job) => ({
    job,
    source: null,
    state: "connecting",
    cursor: job.version,
    retryTimer: null,
  }));
  let stopped = false;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let lastProbe = 0;
  let probing = false;

  function report() {
    if (stopped) {
      return;
    }
    const active = streams.filter((stream) => stream.state !== "closed");
    const status =
      active.length === 0
        ? "polling"
        : active.every((stream) => stream.state === "live")
          ? "live"
          : active.some((stream) => stream.state === "reconnecting" || stream.state === "closed")
            ? "reconnecting"
            : "connecting";
    options.onStatus(status, active.length);
  }

  function scheduleRefresh() {
    if (stopped || refreshTimer) {
      return;
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (!stopped) {
        options.refresh();
      }
    }, 500);
  }

  function stop() {
    if (stopped) {
      return;
    }
    stopped = true;
    clearInterval(pollTimer);
    if (refreshTimer) {
      clearTimeout(refreshTimer);
    }
    for (const stream of streams) {
      stream.source?.close();
      if (stream.retryTimer) {
        clearTimeout(stream.retryTimer);
      }
    }
  }

  function denied() {
    if (!stopped) {
      stop();
      options.onStatus("access-denied", 0);
      options.onAccessDenied();
    }
  }

  async function checkAccess() {
    const now = Date.now();
    if (probing || now - lastProbe < 30_000) {
      return;
    }
    probing = true;
    lastProbe = now;
    try {
      await options.checkAccess();
    } catch (error) {
      if (error instanceof DashboardApiError && (error.status === 401 || error.status === 403)) {
        denied();
      }
    } finally {
      probing = false;
    }
  }

  function connect(stream: Stream) {
    if (stopped || stream.state === "closed") {
      return;
    }
    const query = new URLSearchParams({ after: String(stream.cursor) });
    let source: EventSource;
    try {
      source = options.open(`/api/v1/jobs/${encodeURIComponent(stream.job.id)}/events?${query}`);
    } catch {
      stream.state = "reconnecting";
      stream.retryTimer = setTimeout(() => connect(stream), JOB_POLL_INTERVAL_MS);
      report();
      return;
    }
    stream.source = source;
    stream.state = "connecting";
    source.onopen = () => {
      if (!stopped && stream.source === source) {
        stream.state = "live";
        report();
      }
    };
    source.onmessage = (event) => {
      if (stopped || stream.source !== source) {
        return;
      }
      if (/^(0|[1-9]\d*)$/.test(event.lastEventId)) {
        const cursor = Number(event.lastEventId);
        if (Number.isSafeInteger(cursor) && cursor >= stream.cursor) {
          stream.cursor = cursor;
        }
      }
      scheduleRefresh();
    };
    source.onerror = () => {
      if (stopped || stream.source !== source) {
        return;
      }
      stream.state = "reconnecting";
      report();
      void checkAccess();
      if (source.readyState === 2 && !stream.retryTimer) {
        source.close();
        stream.retryTimer = setTimeout(() => {
          stream.retryTimer = null;
          connect(stream);
        }, JOB_POLL_INTERVAL_MS);
      }
    };
    source.addEventListener("end", (event) => {
      if (stopped || stream.source !== source) {
        return;
      }
      let end: unknown;
      try {
        end = JSON.parse((event as MessageEvent).data);
      } catch {
        end = null;
      }
      const body = end && typeof end === "object" ? (end as Record<string, unknown>) : null;
      if (body?.reason === "unauthorized") {
        denied();
      } else if (body?.retry === true) {
        stream.state = "reconnecting";
        scheduleRefresh();
        report();
      } else {
        source.close();
        stream.state = "closed";
        scheduleRefresh();
        report();
      }
    });
  }

  const pollTimer = setInterval(() => {
    if (!stopped) {
      options.refresh();
    }
  }, JOB_POLL_INTERVAL_MS);
  for (const stream of streams) {
    connect(stream);
  }
  report();
  return stop;
}
