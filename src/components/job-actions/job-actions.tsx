"use client";

import { useRef, useState } from "react";
import type { Job, JobState } from "../../jobs/model";
import { getJob, getJobHandoff, JobActionsApiError, type JobHandoff, transitionJob } from "./api";
import { JobCalls } from "./job-calls";
import { JobEnvironment } from "./job-environment";
import { JobProgress } from "./job-progress";
import { JobProofs } from "./job-proofs";
import { JobQuestionPanel } from "./job-question";
import "./job-actions.css";
import { MergeApproval } from "./merge-approval";
import { StartOver } from "./start-over";

type Props = {
  job: Job;
  onRefresh: () => void | Promise<void>;
};

const deliveryLabels = {
  no_changes: "Nothing to deliver: no code changed.",
  pull_request_open: "Pull request opened.",
  merged: "Pull request merged.",
  not_merged: "Pull request opened but not merged.",
  failed: "Delivery failed.",
} as const;

const runningStates: readonly JobState[] = ["claimed", "working", "waiting", "verifying"];

function actionsFor(state: JobState): { label: string; state: JobState }[] {
  switch (state) {
    case "claimed":
    case "working":
    case "waiting":
    case "verifying":
      return [{ label: "Stop job", state: "stopped" }];
    case "queued":
      return [{ label: "Stop job", state: "stopped" }];
    case "ready":
      return [
        { label: "Mark done", state: "done" },
        { label: "Stop job", state: "stopped" },
      ];
    case "failed":
    case "stopped":
      return [{ label: "Retry job", state: "queued" }];
    case "interrupted":
      return [{ label: "Retry job", state: "queued" }];
    default:
      return [];
  }
}

export function JobActions({ job, onRefresh }: Props) {
  return <JobActionsForJob key={job.id} job={job} onRefresh={onRefresh} />;
}

function JobActionsForJob({ job: suppliedJob, onRefresh }: Props) {
  const [confirming, setConfirming] = useState<JobState | null>(null);
  const [busy, setBusy] = useState(false);
  const [blockedAttempt, setBlockedAttempt] = useState<{
    job: Job;
    state: JobState;
    reconciled: boolean;
  } | null>(null);
  const [reconciledJob, setReconciledJob] = useState<Job | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [retryLimit, setRetryLimit] = useState<string | null>(null);
  const [startOver, setStartOver] = useState(false);
  const [handoff, setHandoff] = useState<JobHandoff | null>(null);
  const [handoffLoaded, setHandoffLoaded] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const operationBusy = useRef(false);
  const refreshBusy = useRef(false);
  const handoffBusy = useRef(false);
  const job = reconciledJob && reconciledJob.version > suppliedJob.version ? reconciledJob : suppliedJob;
  const needsRefresh = blockedAttempt !== null && job.version <= blockedAttempt.job.version;

  function canSelect(state: JobState): boolean {
    return !needsRefresh || (blockedAttempt?.reconciled === true && state === blockedAttempt.state);
  }

  async function loadHandoff() {
    if (handoffBusy.current) {
      return;
    }

    handoffBusy.current = true;
    setHandoffError(null);

    try {
      setHandoff(await getJobHandoff(job.id));
      setHandoffLoaded(true);
    } catch (error) {
      setHandoffError(error instanceof Error ? error.message : "Could not load the handoff.");
    } finally {
      handoffBusy.current = false;
    }
  }

  async function refresh() {
    if (refreshBusy.current || operationBusy.current || !blockedAttempt) {
      return;
    }

    refreshBusy.current = true;
    setBusy(true);
    setBlockedAttempt({ ...blockedAttempt, reconciled: false });

    try {
      const current = await getJob(job.id);

      if (
        current.version < blockedAttempt.job.version ||
        (current.version === blockedAttempt.job.version && current.state !== blockedAttempt.job.state)
      ) {
        throw new Error("The server returned an inconsistent job snapshot.");
      }

      setReconciledJob(current);
      setConfirming(null);

      if (current.version === blockedAttempt.job.version) {
        setBlockedAttempt({ ...blockedAttempt, reconciled: true });
        setMessage(
          "The job version is unchanged. Only the same action can be retried with its original version. " +
            "An earlier request may still finish; compare-and-set prevents applying it twice.",
        );
      } else {
        setMessage("Latest job state loaded.");
      }
    } catch {
      setMessage("Could not verify the latest job state. Refresh again before retrying the action.");
    } finally {
      refreshBusy.current = false;
      setBusy(false);
    }
  }

  async function confirmAction(target: JobState | null = confirming, retryAnyway = false) {
    if (!target || operationBusy.current || refreshBusy.current || !canSelect(target)) {
      return;
    }

    const expectedJob = needsRefresh && blockedAttempt ? blockedAttempt.job : job;
    operationBusy.current = true;
    setBusy(true);
    setMessage(null);

    try {
      await transitionJob(expectedJob, target, { retryAnyway, startOver: target === "queued" && startOver });
      setRetryLimit(null);
    } catch (error) {
      const requestError = error instanceof JobActionsApiError ? error : null;

      if (requestError?.code === "retry_limit") {
        // A clear refusal, not an unknown outcome: nothing changed, and the person can choose to go on.
        setRetryLimit(requestError.message);
        setMessage(null);
        setConfirming(null);
        operationBusy.current = false;
        setBusy(false);
        return;
      }

      if (!requestError || requestError.ambiguous || requestError.status === 409) {
        setBlockedAttempt({ job: expectedJob, state: target, reconciled: false });
      }

      setMessage(error instanceof Error ? error.message : "The job action failed.");
      setConfirming(null);
      operationBusy.current = false;
      setBusy(false);
      return;
    }

    setBlockedAttempt({ job: expectedJob, state: target, reconciled: false });
    setConfirming(null);
    setMessage("Job action succeeded. Waiting for a newer job version before enabling controls.");

    try {
      await onRefresh();
    } catch {
      setMessage("Job action succeeded, but refresh failed. Waiting for a newer job version.");
    } finally {
      operationBusy.current = false;
      setBusy(false);
    }
  }

  // A question that waits for its answer is not a failure to retry: answering it queues the job again.
  const availableActions: { label: string; state: JobState }[] = suppliedJob.parked
    ? [{ label: "Stop job", state: "stopped" }]
    : actionsFor(job.state);
  const confirmation = availableActions.find((action) => action.state === confirming);

  return (
    <section className="job-actions" aria-label="Job actions">
      {availableActions.length > 0 && (
        <div className="job-actions-controls">
          <h3>Manual controls</h3>
          {job.state === "interrupted" && !suppliedJob.parked && (
            <p>
              Before retrying an interrupted job, verify that its previous worker has stopped; it may still be running.
            </p>
          )}
          {availableActions.map((action) => (
            <button
              key={action.state}
              type="button"
              disabled={busy || !canSelect(action.state)}
              onClick={() => {
                setMessage(null);
                setConfirming(action.state);
              }}
            >
              {action.label}
            </button>
          ))}
          {confirmation && (
            <div className="job-actions-confirmation" role="group" aria-label="Confirm job action">
              <p>
                {job.state === "interrupted" && confirmation.state === "queued"
                  ? "The previous worker may still be running. Verify that it has stopped before retrying."
                  : runningStates.includes(job.state)
                    ? "Stop the agent? It stops within about half a minute. Its work so far is kept on the worker."
                    : `Confirm moving this job from ${job.state} to ${confirmation.state}?`}
              </p>
              {confirmation.state === "queued" && <StartOver checked={startOver} onChange={setStartOver} />}
              <button
                type="button"
                disabled={busy || !canSelect(confirmation.state)}
                onClick={() => void confirmAction()}
              >
                {busy ? "Updating…" : `Confirm ${confirmation.label.toLowerCase()}`}
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirming(null)}>
                Cancel
              </button>
            </div>
          )}
        </div>
      )}
      {needsRefresh && (
        <button type="button" disabled={busy} onClick={() => void refresh()}>
          Refresh job state
        </button>
      )}
      {message && <p role={needsRefresh ? "alert" : "status"}>{message}</p>}
      {retryLimit && (
        <div className="job-actions-confirmation" role="group" aria-label="Retry limit reached">
          <p>{retryLimit.replace(/\. Retry anyway to run it again\.$/, ".")} Running it again may cost more.</p>
          <button type="button" disabled={busy} onClick={() => void confirmAction("queued", true)}>
            Retry anyway
          </button>
          <button type="button" disabled={busy} onClick={() => setRetryLimit(null)}>
            Leave it
          </button>
        </div>
      )}

      {job.state === "ready" && <MergeApproval job={job} onRefresh={onRefresh} />}

      <JobQuestionPanel jobId={job.id} waiting={job.state === "waiting" || suppliedJob.parked === true} />

      <JobProgress jobId={job.id} live={["claimed", "working", "waiting", "verifying"].includes(job.state)} />

      <JobCalls jobId={job.id} live={["claimed", "working", "waiting", "verifying"].includes(job.state)} />

      <JobProofs jobId={job.id} />

      <JobEnvironment jobId={job.id} locked={["claimed", "working", "waiting", "verifying"].includes(job.state)} />

      <details
        className="job-actions-handoff"
        onToggle={(event) => {
          const open = event.currentTarget.open;
          setHandoffOpen(open);

          if (open && !handoffLoaded) {
            void loadHandoff();
          }
        }}
      >
        <summary>Worker handoff</summary>
        <p>
          The branch and any uncommitted changes stay on the worker. Review them there before pushing. The branch shown
          is the expected name, not proof it exists; failed attempts may never create a workspace or branch.
        </p>
        {handoffError && <p role="alert">{handoffError}</p>}
        {handoffOpen && !handoffLoaded && !handoffError && <p role="status">Loading worker handoff…</p>}
        {handoffLoaded && handoff === null && <p>No worker attempt is recorded for this job yet.</p>}
        {handoff && (
          <dl>
            <dt>Worker</dt>
            <dd>{handoff.workerId}</dd>
            <dt>Attempt generation</dt>
            <dd>{handoff.generation}</dd>
            <dt>Expected branch</dt>
            <dd>
              <code>{handoff.branch}</code>
            </dd>
            {handoff.delivery && (
              <>
                <dt>Delivery</dt>
                <dd>
                  {handoff.delivery.mergeWhenGreen
                    ? "Waiting for checks, merges by itself."
                    : deliveryLabels[handoff.delivery.status]}
                  {handoff.delivery.pullRequestUrl && (
                    <>
                      {" "}
                      <a href={handoff.delivery.pullRequestUrl} rel="noreferrer noopener" target="_blank">
                        Open pull request
                        {handoff.delivery.pullRequestNumber ? ` #${handoff.delivery.pullRequestNumber}` : ""}
                      </a>
                    </>
                  )}
                  <br />
                  <span className="whitespace-pre-wrap">{handoff.delivery.detail}</span>
                </dd>
              </>
            )}
          </dl>
        )}
        <button type="button" disabled={busy} onClick={() => void loadHandoff()}>
          Refresh handoff
        </button>
      </details>
    </section>
  );
}
