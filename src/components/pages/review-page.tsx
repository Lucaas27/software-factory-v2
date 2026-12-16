"use client";

import { AlertTriangle, Check, ExternalLink, Info, MessageCircleQuestion, RefreshCw, Undo2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { Job } from "../../jobs/model";
import { cn } from "../../lib/cn";
import { approveJob, getJobReview, type JobReview, redeliverJob, sendBackJob } from "../dashboard/api";
import { useLiveJobs } from "../dashboard/use-live-jobs";
import { getJobHandoff, type JobHandoff, transitionJob } from "../job-actions/api";
import { JobQuestionPanel } from "../job-actions/job-question";
import { mergeQuestion } from "../job-actions/merge-approval";
import { StartOver } from "../job-actions/start-over";
import { PageHeader } from "../shell/app-shell";
import { useProject } from "../shell/project-context";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/field";
import { Markdown, plainText } from "../ui/markdown";
import { ago, JobSheet, repositoryLabel } from "../work/job-board";
import { useJobs } from "./use-jobs";
import "../job-actions/job-actions.css";
import { asks, attention, QuestionNotice } from "../shell/attention";
import { JobNumber } from "../work/job-number";

type Tab = "review" | "questions";

function PullRequestLink({ jobId }: { jobId: string }) {
  const [handoff, setHandoff] = useState<JobHandoff | null>(null);

  useEffect(() => {
    let cancelled = false;

    getJobHandoff(jobId).then(
      (value) => {
        if (!cancelled) {
          setHandoff(value);
        }
      },
      () => undefined,
    );

    return () => {
      cancelled = true;
    };
  }, [jobId]);

  const delivery = handoff?.delivery;

  if (!delivery) {
    return null;
  }

  return delivery.pullRequestUrl ? (
    <a
      href={delivery.pullRequestUrl}
      target="_blank"
      rel="noreferrer noopener"
      className="inline-flex items-center gap-1 text-xs text-primary"
    >
      <ExternalLink className="size-3" aria-hidden />
      Pull request{delivery.pullRequestNumber ? ` #${delivery.pullRequestNumber}` : ""}
    </a>
  ) : (
    <span className="text-xs text-muted-foreground">{delivery.detail}</span>
  );
}

/** Why the job is here: delivery outcome, what the agent was unsure about, questions, missing proof. */
/** What the approve button says, from what is known about the job's pull request. */
export function approveLabel(review: { mergeable?: boolean; merging?: boolean } | undefined) {
  if (!review) {
    return { text: "Approve", disabled: true };
  }

  if (review.merging) {
    return { text: "Merging once checks pass", disabled: true };
  }

  return { text: review.mergeable ? "Approve and merge" : "Approve and mark done", disabled: false };
}

function ReviewReasons({
  jobId,
  version,
  pending,
  onRedeliver,
  onLoaded,
}: {
  jobId: string;
  version: number;
  pending: boolean;
  onLoaded: (review: { mergeable?: boolean; merging?: boolean }) => void;
  onRedeliver: () => void;
}) {
  const [review, setReview] = useState<JobReview | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;

    getJobReview(jobId).then(
      (value) => {
        if (!cancelled) {
          setReview(value);
          onLoaded(value);
          setFailed(false);
        }
      },
      () => {
        if (!cancelled) {
          setFailed(true);
          // Nothing is known about a pull request, so the button only offers what it can be sure of.
          onLoaded({});
        }
      },
    );

    return () => {
      cancelled = true;
    };
  }, [jobId, version, onLoaded]);

  if (failed) {
    return <p className="m-0 text-xs text-muted-foreground">Could not load why this job is here.</p>;
  }

  return review ? <ReasonList reasons={review.reasons} pending={pending} onRedeliver={onRedeliver} /> : null;
}

export function ReasonList({
  reasons,
  onRedeliver,
  pending = false,
}: {
  reasons: JobReview["reasons"];
  onRedeliver: () => void;
  pending?: boolean;
}) {
  if (reasons.length === 0) {
    return null;
  }

  return (
    <ul className="m-0 flex list-none flex-col gap-1.5 p-0" aria-label="Why this is in review">
      {reasons.map((reason) => (
        <li key={reason.kind} className="flex items-start gap-2 text-sm">
          {reason.tone === "attention" ? (
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
          ) : (
            <Info className="mt-0.5 size-3.5 shrink-0 text-info" aria-hidden />
          )}
          <span className="min-w-0">
            <span className="font-medium">{reason.title}</span>
            {reason.detail && <Markdown className="text-xs text-muted-foreground">{reason.detail}</Markdown>}
            {reason.redeliver && (
              <Button size="sm" variant="outline" className="mt-1" disabled={pending} onClick={onRedeliver}>
                <RefreshCw />
                Try delivery again
              </Button>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

function ReviewCard({
  job,
  label,
  onOpen,
  onRefresh,
}: {
  job: Job;
  label: string;
  onOpen: () => void;
  onRefresh: () => Promise<void>;
}) {
  // What was offered when the person pressed the button, so it cannot change under them.
  const [confirming, setConfirming] = useState<"merge" | "done" | null>(null);
  const [sendingBack, setSendingBack] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [startOver, setStartOver] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<{ mergeable?: boolean; merging?: boolean }>();
  const approval = approveLabel(review);

  async function approve() {
    setPending(true);
    setError(null);

    try {
      await approveJob(job);
      setReview({ merging: true });
      await onRefresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not approve the job.");
    } finally {
      setPending(false);
      setConfirming(null);
    }
  }

  async function markDone() {
    setPending(true);
    setError(null);

    try {
      await transitionJob(job, "done");
      await onRefresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not mark the job done.");
    } finally {
      setPending(false);
      setConfirming(null);
    }
  }

  async function redeliver() {
    setPending(true);
    setError(null);

    try {
      await redeliverJob(job);
      await onRefresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not try delivery again.");
    } finally {
      setPending(false);
    }
  }

  async function sendBack() {
    setPending(true);
    setError(null);

    try {
      await sendBackJob(job, feedback.trim(), { startOver });
      setSendingBack(false);
      setFeedback("");
      await onRefresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not send the job back.");
    } finally {
      setPending(false);
    }
  }

  return (
    <article className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <button
            type="button"
            onClick={onOpen}
            className="cursor-pointer border-0 bg-transparent p-0 text-left font-medium text-foreground hover:text-primary"
          >
            <JobNumber number={job.number} />
            {job.title}
          </button>
          <span className="text-xs text-muted-foreground">
            {label} · created {ago(job.createdAt)}
            {job.updatedAt && ` · updated ${ago(job.updatedAt)}`}
          </span>
        </div>
        {job.withLead && <Badge tone="info">With the lead agent</Badge>}
        <Badge tone="success">ready</Badge>
      </div>
      {job.description && (
        <p className="m-0 line-clamp-3 text-sm text-muted-foreground">{plainText(job.description)}</p>
      )}
      <ReviewReasons
        jobId={job.id}
        version={job.version}
        pending={pending}
        onRedeliver={() => void redeliver()}
        onLoaded={setReview}
      />
      <PullRequestLink jobId={job.id} />
      {sendingBack ? (
        <form
          className="flex flex-col gap-2 rounded-md bg-warning/10 p-2"
          onSubmit={(event) => {
            event.preventDefault();
            void sendBack();
          }}
        >
          <label htmlFor={`rework-${job.id}`} className="text-sm">
            What should the agent change? It starts a new attempt with your note.
          </label>
          <Textarea
            id={`rework-${job.id}`}
            value={feedback}
            maxLength={4000}
            required
            onChange={(event) => setFeedback(event.target.value)}
            placeholder="For example: the button is still blue on the settings page; make it match the others."
          />
          <StartOver checked={startOver} onChange={setStartOver} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" type="submit" disabled={pending || !feedback.trim()}>
              {pending ? "Sending…" : "Send back to the queue"}
            </Button>
            <Button size="sm" type="button" variant="ghost" disabled={pending} onClick={() => setSendingBack(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : confirming ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md bg-success/10 p-2 text-sm">
          {confirming === "merge" ? mergeQuestion : "Mark it done? It leaves the queue."}
          <Button size="sm" disabled={pending} onClick={() => void (confirming === "merge" ? approve() : markDone())}>
            {pending ? "Updating…" : confirming === "merge" ? "Yes, merge it" : "Yes, mark done"}
          </Button>
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirming(null)}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={approval.disabled}
            onClick={() => setConfirming(review?.mergeable ? "merge" : "done")}
          >
            <Check />
            {approval.text}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setSendingBack(true)}>
            <Undo2 />
            Send back
          </Button>
          <Button size="sm" variant="outline" onClick={onOpen}>
            Details, proof and history
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="m-0 text-xs text-danger">
          {error}
        </p>
      )}
    </article>
  );
}

export function ReviewPage() {
  const { repositories, repoId } = useProject();
  const jobs = useJobs();
  const [tab, setTab] = useState<Tab>("review");
  const [openId, setOpenId] = useState<string | null>(null);
  useLiveJobs(
    jobs.items,
    !jobs.accessDenied,
    () => void jobs.refresh(),
    () => jobs.invalidate(),
  );
  const refresh = () => jobs.refresh();
  const ready = jobs.items.filter((job) => job.state === "ready");
  const waiting = jobs.items.filter(asks);
  // The lead agent's work is listed too, so the person can step in, but it is not counted as theirs.
  const yours = attention(jobs.items);
  const openJob = openId ? (jobs.items.find((job) => job.id === openId) ?? null) : null;
  const agent = (job: Job) => ({ claude: "Claude", codex: "Codex", copilot: "Copilot" })[job.provider];
  const label = (job: Job) => (repoId ? agent(job) : `${repositoryLabel(job, repositories.items)} · ${agent(job)}`);
  const tabs = [
    { id: "review", label: "Ready for review", count: yours.count - yours.asking },
    { id: "questions", label: "Agent questions", count: yours.asking },
  ] as const;

  return (
    <>
      <PageHeader
        title="Review Queue"
        description="Work that needs you: finished jobs to check, and agents waiting for an answer."
        actions={
          <Button variant="outline" size="sm" disabled={jobs.loading} onClick={() => void refresh()}>
            <RefreshCw />
            Refresh
          </Button>
        }
      />
      <div className="mb-4 flex gap-1 border-b border-border" role="tablist" aria-label="Review Queue">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={cn(
              "-mb-px flex cursor-pointer items-center gap-2 border-0 border-b-2 border-transparent bg-transparent px-3 " +
                "py-2 text-sm text-muted-foreground hover:text-foreground",
              tab === item.id && "border-primary text-foreground",
            )}
          >
            {item.label}
            <span
              className={cn(
                "rounded-full px-1.5 text-xs",
                item.id === "questions" && item.count > 0 ? "bg-warning font-medium text-background" : "bg-muted",
              )}
            >
              {item.count}
            </span>
          </button>
        ))}
      </div>
      {tab === "review" && <QuestionNotice asking={yours.asking} onShow={() => setTab("questions")} />}
      {!jobs.loaded && jobs.loading && (
        <p className="text-sm text-muted-foreground" role="status">
          Loading…
        </p>
      )}
      {jobs.error && (
        <p role="alert" className="text-sm text-danger">
          Could not load jobs. {jobs.error}
        </p>
      )}
      {jobs.loaded &&
        tab === "review" &&
        (ready.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
            Nothing to review. Finished jobs show up here.
          </p>
        ) : (
          <div className="grid gap-3 lg:grid-cols-2">
            {ready.map((job) => (
              <ReviewCard
                key={job.id}
                job={job}
                label={label(job)}
                onOpen={() => setOpenId(job.id)}
                onRefresh={refresh}
              />
            ))}
          </div>
        ))}
      {jobs.loaded &&
        tab === "questions" &&
        (waiting.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
            No agent is waiting for an answer.
          </p>
        ) : (
          <div className="grid gap-3 lg:grid-cols-2">
            {waiting.map((job) => (
              <article key={job.id} className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
                <div className="flex items-start gap-2">
                  <MessageCircleQuestion className="mt-0.5 size-4 text-warning" aria-hidden />
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <button
                      type="button"
                      onClick={() => setOpenId(job.id)}
                      className="cursor-pointer border-0 bg-transparent p-0 text-left font-medium hover:text-primary"
                    >
                      <JobNumber number={job.number} />
                      {job.title}
                    </button>
                    <span className="text-xs text-muted-foreground">
                      {label(job)} · {ago(job.createdAt)}
                    </span>
                  </div>
                  {job.withLead && <Badge tone="info">With the lead agent</Badge>}
                </div>
                <div className="job-actions">
                  <JobQuestionPanel jobId={job.id} waiting />
                </div>
              </article>
            ))}
          </div>
        ))}
      {jobs.nextCursor !== null && (
        <p className="mt-4 text-xs text-muted-foreground">
          Only the newest jobs are checked.{" "}
          <Button size="sm" variant="outline" disabled={jobs.loading} onClick={() => void jobs.loadMore()}>
            Check older jobs
          </Button>
        </p>
      )}
      <JobSheet job={openJob} repositories={repositories.items} onClose={() => setOpenId(null)} onRefresh={refresh} />
    </>
  );
}
