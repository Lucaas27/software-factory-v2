"use client";

import { useEffect, useState } from "react";
import type { Job } from "../../jobs/model";
import { approveJob, getJobReview } from "../dashboard/api";

/** "Approve and merge" for a job in Review whose pull request the factory can merge; nothing otherwise. */
export function MergeApproval({ job, onRefresh }: { job: Job; onRefresh: () => void | Promise<void> }) {
  const [mergeable, setMergeable] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setMergeable(false);
    getJobReview(job.id).then(
      (review) => {
        if (!cancelled) {
          setMergeable(Boolean(review.mergeable));
        }
      },
      () => {},
    );

    return () => {
      cancelled = true;
    };
  }, [job.id, job.version]);

  async function approve() {
    setPending(true);
    setError(null);

    try {
      await approveJob(job);
      await onRefresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not approve the job.");
    } finally {
      setPending(false);
      setConfirming(false);
    }
  }

  if (!mergeable) {
    return null;
  }

  return (
    <div className="job-actions-confirmation">
      {confirming ? (
        <>
          <p>{mergeQuestion}</p>
          <button type="button" disabled={pending} onClick={() => void approve()}>
            {pending ? "Approving…" : "Yes, merge it"}
          </button>
          <button type="button" disabled={pending} onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </>
      ) : (
        <button type="button" onClick={() => setConfirming(true)}>
          Approve and merge
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export const mergeQuestion = "Merge the pull request? It merges once its checks pass, and the job is then done.";
