"use client";

import { useEffect, useState } from "react";
import { getJobCalls, type JobCall } from "./api";

const refreshMs = 10_000;

export function CallList({ calls }: { calls: JobCall[] }) {
  if (calls.length === 0) {
    return null;
  }

  return (
    <details>
      <summary>Connection calls</summary>
      <ul className="job-calls">
        {calls.map((call, index) => (
          <li key={`${call.at}-${index}`}>
            {new Date(call.at).toLocaleTimeString()} · {call.connection} · {call.tool} · {call.status}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** What the job asked of its connections: the tool and how it went, never what was asked or answered. */
export function JobCalls({ jobId, live }: { jobId: string; live: boolean }) {
  const [calls, setCalls] = useState<JobCall[]>([]);

  useEffect(() => {
    let cancelled = false;
    // A failure shows nothing rather than an error on every job: the list is only an extra.
    const load = () =>
      getJobCalls(jobId).then(
        (next) => !cancelled && setCalls(next),
        () => {},
      );
    void load();
    const timer = live ? setInterval(load, refreshMs) : undefined;

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [jobId, live]);

  return <CallList calls={calls} />;
}
