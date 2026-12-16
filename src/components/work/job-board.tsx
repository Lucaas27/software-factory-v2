"use client";

import { Archive, Clock, GitBranch, Link2, LoaderCircle, Pause, Trash2 } from "lucide-react";
import { useState } from "react";
import { NEW_PROJECT_ID } from "../../goals/new-project";
import { type Job, type JobWaitsFor, jobRef } from "../../jobs/model";
import { cn } from "../../lib/cn";
import type { Repository } from "../../repositories/model";
import type { AgentConnection } from "../dashboard/api";
import { deleteJob, dropJobDependency, fixJobConflicts, releaseJob, setJobArchived } from "../dashboard/api";
import { JobActions } from "../job-actions/job-actions";
import { LeadNotes } from "../lead/lead-notes";
import { aboutJob, NeedsYou } from "../lead/needs-you";
import { useAgents, waitingForAgent } from "../settings/agents-card";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle, SheetContent } from "../ui/dialog";
import { Markdown, plainText } from "../ui/markdown";
import { type StageId, stageOf, stages, stateText } from "../work/stages";
import { AgentChange } from "./agent-change";
import { JobNumber } from "./job-number";

const stageColours: Record<StageId, string> = {
  plan: "bg-muted-foreground",
  queued: "bg-info",
  run: "bg-primary",
  check: "bg-warning",
  review: "bg-success",
  done: "bg-muted-foreground/60",
};

const stateTones: Record<Job["state"], "default" | "primary" | "success" | "warning" | "danger" | "info"> = {
  queued: "info",
  claimed: "primary",
  working: "primary",
  waiting: "warning",
  verifying: "warning",
  ready: "success",
  done: "default",
  failed: "danger",
  stopped: "default",
  interrupted: "danger",
};

const agentNames: Record<Job["provider"], string> = { claude: "Claude", codex: "Codex", copilot: "Copilot" };

export function repositoryLabel(job: Job, repositories: Repository[]): string {
  const repository = repositories.find((item) => item.id === job.repositoryId);

  return repository
    ? `${repository.owner}/${repository.name}`
    : job.repositoryId === NEW_PROJECT_ID
      ? "New project"
      : "Unknown repository";
}

export function ago(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));

  if (minutes < 1) {
    return "just now";
  }

  if (minutes < 60) {
    return `${minutes}m ago`;
  }

  const hours = Math.round(minutes / 60);

  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

function StateBadge({ job }: { job: Job }) {
  const tone = job.parked ? "warning" : job.held ? "default" : stateTones[job.state];

  return <Badge tone={tone}>{stateText(job)}</Badge>;
}

function ArchiveButton({ job, onRefresh }: { job: Job; onRefresh: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <span className="inline-flex items-center gap-2">
      <Button
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={async () => {
          setPending(true);
          setError(null);

          try {
            await setJobArchived(job.id, !job.archived);
            await onRefresh();
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : "Could not change the job.");
          } finally {
            setPending(false);
          }
        }}
      >
        <Archive />
        {job.archived ? "Restore" : "Archive"}
      </Button>
      {error && (
        <span role="alert" className="text-xs text-danger">
          {error}
        </span>
      )}
    </span>
  );
}

function FixConflicts({ job, onRefresh }: { job: Job; onRefresh: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-2 rounded-md border border-warning/40 bg-card p-3 text-sm">
      <span>
        Pull request #{job.conflictingPullRequest} conflicts with the main branch. The agent can merge it in and resolve
        the conflicts on the same pull request. The job then comes back to Review for you to check.
      </span>
      <span className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={pending}
          onClick={async () => {
            setPending(true);
            setError(null);

            try {
              await fixJobConflicts(job);
              await onRefresh();
            } catch (reason) {
              setError(reason instanceof Error ? reason.message : "Could not queue the fix.");
            } finally {
              setPending(false);
            }
          }}
        >
          {pending ? "Queuing…" : "Fix conflicts"}
        </Button>
        {error && (
          <span role="alert" className="text-xs text-danger">
            {error}
          </span>
        )}
      </span>
    </div>
  );
}

/** Shown when the pull request a job waits for was closed unmerged, so the wait would never end. */
function StartWithout({ job, waiting, onRefresh }: { job: Job; waiting: JobWaitsFor; onRefresh: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-card p-3 text-sm">
      <span>
        Pull request #{waiting.unmergedPullRequest} for job {jobRef(waiting)} was closed without being merged, so this
        job will not start on its own.
        {confirming && " Started now, it will not have that work."}
      </span>
      <span className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={async () => {
            if (!confirming) {
              setConfirming(true);
              return;
            }

            setPending(true);
            setError(null);

            try {
              await dropJobDependency(job.id, waiting.id);
              await onRefresh();
            } catch (reason) {
              setError(reason instanceof Error ? reason.message : "Could not change the job.");
            } finally {
              setPending(false);
            }
          }}
        >
          {pending ? "Starting…" : confirming ? "Yes, start without it" : "Start without it"}
        </Button>
        {confirming && !pending && (
          <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
            Keep waiting
          </Button>
        )}
        {error && (
          <span role="alert" className="text-xs text-danger">
            {error}
          </span>
        )}
      </span>
    </div>
  );
}

/** Deletes a job that is still in Plan. It asks first, because the job cannot be brought back. */
function DeleteButton({ job, onRefresh }: { job: Job; onRefresh: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    setPending(true);
    setError(null);

    try {
      await deleteJob(job.id);
      await onRefresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not delete the job.");
      setPending(false);
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {confirming ? (
        <>
          <span>Delete {jobRef(job)}? Jobs waiting for it are put on hold.</span>
          <Button size="sm" variant="danger" disabled={pending} onClick={() => void remove()}>
            Delete
          </Button>
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirming(false)}>
            Keep
          </Button>
        </>
      ) : (
        <Button size="sm" variant="ghost" aria-label={`Delete job ${jobRef(job)}`} onClick={() => setConfirming(true)}>
          <Trash2 />
          Delete
        </Button>
      )}
      {error && (
        <span role="alert" className="text-danger">
          {error}
        </span>
      )}
    </span>
  );
}

function ReleaseButton({ job, onRefresh }: { job: Job; onRefresh: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <span className="inline-flex items-center gap-2">
      <Button
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={async (event) => {
          event.stopPropagation();
          setPending(true);
          setError(null);

          try {
            await releaseJob(job.id);
            await onRefresh();
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : "Could not release the job.");
          } finally {
            setPending(false);
          }
        }}
      >
        {pending ? "Releasing…" : "Release"}
      </Button>
      {error && (
        <span role="alert" className="text-xs text-danger">
          {error}
        </span>
      )}
    </span>
  );
}

/** What is being done to the job right now, or null when it is just sitting there. */
function activityOf(job: Job): string | null {
  if (job.state === "claimed" || job.state === "working") {
    return "Agent is working";
  }

  if (job.state === "verifying") {
    return "Checking the work";
  }

  if (job.leadRun) {
    return job.leadRun === "running" ? "Lead is working on this" : "Lead will look at this shortly";
  }

  return job.mergePending ? "Waiting for checks to merge" : null;
}

function Activity({ job }: { job: Job }) {
  const words = activityOf(job);

  return words ? (
    <span role="status" className="flex items-center gap-1.5 text-xs text-primary">
      <LoaderCircle className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
      {words}
    </span>
  ) : null;
}

function JobCard({
  job,
  repositories,
  showRepository,
  onOpen,
  onRefresh,
  agents = [],
}: {
  agents?: readonly AgentConnection[];
  job: Job;
  repositories: Repository[];
  showRepository: boolean;
  onOpen: (job: Job) => void;
  onRefresh: () => Promise<void>;
}) {
  return (
    <article
      className={cn(
        "group flex flex-col gap-2 rounded-md border border-border bg-card p-3 text-sm shadow-sm transition-colors",
        "hover:border-primary/60",
      )}
    >
      <button
        type="button"
        onClick={() => onOpen(job)}
        className="cursor-pointer border-0 bg-transparent p-0 text-left font-medium text-foreground hover:text-primary"
      >
        <JobNumber number={job.number} />
        {job.title}
      </button>
      {job.description && (
        <p className="m-0 line-clamp-2 text-xs text-muted-foreground">{plainText(job.description)}</p>
      )}
      {showRepository && (
        <span className="flex items-center gap-1 truncate text-xs text-muted-foreground">
          <GitBranch className="size-3" aria-hidden />
          {repositoryLabel(job, repositories)}
        </span>
      )}
      {job.waitsFor && job.waitsFor.length > 0 && (
        <span className="flex items-center gap-1 text-xs text-warning">
          <Link2 className="size-3" aria-hidden />
          Waits for{" "}
          {job.waitsFor
            .map((waiting) =>
              waiting.unmergedPullRequest
                ? `${jobRef(waiting)} to be merged (PR #${waiting.unmergedPullRequest}` +
                  `${waiting.pullRequestClosed ? ", closed" : ""})`
                : jobRef(waiting),
            )
            .join(", ")}
        </span>
      )}
      <Activity job={job} />
      {waitingForAgent(job, agents) && <span className="text-xs text-warning">{waitingForAgent(job, agents)}</span>}
      <div className="flex flex-wrap items-center gap-1.5">
        <StateBadge job={job} />
        <Badge>{agentNames[job.provider]}</Badge>
        {job.conflictingPullRequest && <Badge tone="warning">Has conflicts</Badge>}
        {job.mergePending && <Badge>Waiting for checks, merges by itself</Badge>}
        {job.withLead && !job.mergePending && <Badge tone="info">With the lead agent</Badge>}
      </div>
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <Clock className="size-3 shrink-0" aria-hidden />
        <span>
          {`created ${ago(job.createdAt)}`}
          {job.updatedAt && ` · updated ${ago(job.updatedAt)}`}
        </span>
      </div>
      {job.held && (
        <div className="flex flex-col gap-1.5 border-t border-border pt-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <Pause className="size-3" aria-hidden />
            Held until you release it
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <ReleaseButton job={job} onRefresh={onRefresh} />
            <DeleteButton job={job} onRefresh={onRefresh} />
          </div>
        </div>
      )}
    </article>
  );
}

export function JobBoard({
  jobs,
  repositories,
  showRepository,
  onOpen,
  onRefresh,
  onArchiveDone,
}: {
  jobs: Job[];
  repositories: Repository[];
  showRepository: boolean;
  onOpen: (job: Job) => void;
  onRefresh: () => Promise<void>;
  // Absent while looking at archived jobs.
  onArchiveDone?: () => void;
}) {
  const attention = jobs.filter((job) => stageOf(job) === null);
  const { agents } = useAgents();

  return (
    <div className="flex flex-col gap-6">
      <div className="overflow-x-auto pb-2" role="region" aria-label="Job stages" tabIndex={0}>
        <div className="grid min-w-[60rem] grid-cols-6 gap-2">
          {stages.map((stage) => {
            const items = jobs.filter((job) => stageOf(job) === stage.id);

            return (
              <section key={stage.id} aria-label={stage.label} className="flex min-w-0 flex-col gap-2">
                {/* A fixed height, so a button in one column's heading cannot push its list below the others. */}
                <header className="flex h-8 items-center gap-2 px-1" title={stage.hint}>
                  <span className={cn("size-2 rounded-full", stageColours[stage.id])} aria-hidden />
                  <h2 className="m-0 font-mono text-xs font-semibold uppercase tracking-wide">{stage.label}</h2>
                  <span className="ml-auto rounded-full bg-muted px-2 text-xs text-muted-foreground">
                    {items.length}
                  </span>
                  {stage.id === "done" && items.length > 0 && onArchiveDone && (
                    <Button
                      size="icon"
                      variant="outline"
                      className="size-7"
                      title="Archive all done jobs"
                      aria-label="Archive all done jobs"
                      onClick={onArchiveDone}
                    >
                      <Archive />
                    </Button>
                  )}
                </header>
                {/* Room for two lines, so every list starts at the same height. */}
                <p className="m-0 min-h-8 px-1 text-xs text-muted-foreground">{stage.hint}</p>
                <div className="flex min-h-24 flex-1 flex-col gap-2 rounded-lg bg-muted/40 p-2">
                  {items.map((job) => (
                    <JobCard
                      key={job.id}
                      job={job}
                      repositories={repositories}
                      showRepository={showRepository}
                      onOpen={onOpen}
                      onRefresh={onRefresh}
                      agents={agents}
                    />
                  ))}
                  {items.length === 0 && (
                    <p className="m-auto text-center text-xs text-muted-foreground">Nothing here</p>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      </div>
      {attention.length > 0 && (
        <section aria-label="Needs attention" className="flex flex-col gap-2">
          <h2 className="m-0 flex items-center gap-2 font-mono text-xs font-semibold uppercase tracking-wide">
            <span className="size-2 rounded-full bg-danger" aria-hidden />
            Needs attention
            <span className="rounded-full bg-muted px-2 font-sans text-xs font-normal text-muted-foreground">
              {attention.length}
            </span>
          </h2>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {attention.map((job) => (
              <JobCard
                key={job.id}
                job={job}
                repositories={repositories}
                showRepository={showRepository}
                onOpen={onOpen}
                onRefresh={onRefresh}
                agents={agents}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function JobList({
  jobs,
  repositories,
  onOpen,
}: {
  jobs: Job[];
  repositories: Repository[];
  onOpen: (job: Job) => void;
}) {
  return (
    <div className="overflow-x-auto rounded-lg border border-border" role="region" aria-label="Job list" tabIndex={0}>
      <table className="w-full border-collapse text-sm">
        <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="px-3 py-2 font-medium">
              Job
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Repository
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Agent
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              State
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Created
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Updated
            </th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((job) => (
            <tr key={job.id} className="border-t border-border hover:bg-muted/40">
              <td className="px-3 py-2">
                <button
                  type="button"
                  onClick={() => onOpen(job)}
                  className="cursor-pointer border-0 bg-transparent p-0 text-left font-medium text-foreground hover:text-primary"
                >
                  <JobNumber number={job.number} />
                  {job.title}
                </button>
              </td>
              <td className="px-3 py-2 text-muted-foreground">{repositoryLabel(job, repositories)}</td>
              <td className="px-3 py-2">{agentNames[job.provider]}</td>
              <td className="px-3 py-2">
                <StateBadge job={job} />
              </td>
              <td className="px-3 py-2 text-muted-foreground">{ago(job.createdAt)}</td>
              <td className="px-3 py-2 text-muted-foreground">{job.updatedAt && ago(job.updatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Everything about one job, in a panel that slides in from the right. */
export function JobSheet({
  job,
  repositories,
  onClose,
  onRefresh,
}: {
  job: Job | null;
  repositories: Repository[];
  onClose: () => void;
  onRefresh: () => Promise<void>;
}) {
  return (
    <Dialog open={job !== null} onOpenChange={(open) => !open && onClose()}>
      {job && (
        <SheetContent>
          <DialogHeader>
            <div className="flex flex-wrap items-center gap-1.5">
              <StateBadge job={job} />
              <Badge>{agentNames[job.provider]}</Badge>
              {job.changeType && <Badge tone="info">{job.changeType}</Badge>}
              {job.model && <Badge>{job.model}</Badge>}
              {job.effort && <Badge>{job.effort} effort</Badge>}
            </div>
            <DialogTitle className="text-lg">
              <JobNumber number={job.number} />
              {job.title}
            </DialogTitle>
            <DialogDescription>
              {repositoryLabel(job, repositories)} · created {ago(job.createdAt)}
              {job.updatedAt && ` · updated ${ago(job.updatedAt)}`}
            </DialogDescription>
          </DialogHeader>
          <Activity job={job} />
          <NeedsYou about={aboutJob(job.id)} onJob onChanged={onRefresh} />
          {job.held && (
            <div className="flex items-center gap-2 rounded-md border border-border bg-card p-3 text-sm">
              <Pause className="size-4 text-muted-foreground" aria-hidden />
              Held: it will not run until you release it.
              <span className="ml-auto">
                <ReleaseButton job={job} onRefresh={onRefresh} />
              </span>
            </div>
          )}
          {job.held && job.state === "queued" && (
            <div className="text-sm">
              <DeleteButton job={job} onRefresh={onRefresh} />
            </div>
          )}
          {job.waitsFor
            ?.filter((waiting) => waiting.pullRequestClosed)
            .map((waiting) => (
              <StartWithout key={waiting.id} job={job} waiting={waiting} onRefresh={onRefresh} />
            ))}
          {job.waitsFor && job.waitsFor.length > 0 && (
            <p className="m-0 text-sm text-warning">
              Waits for{" "}
              {job.waitsFor
                .map((waiting) =>
                  waiting.unmergedPullRequest
                    ? `${jobRef(waiting)} (PR #${waiting.unmergedPullRequest} is not merged yet)`
                    : `${jobRef(waiting)} (${waiting.state})`,
                )
                .join(", ")}
            </p>
          )}
          {job.description && (
            <Markdown className="rounded-md border border-border bg-card p-3 text-sm">{job.description}</Markdown>
          )}
          {job.conflictingPullRequest && <FixConflicts job={job} onRefresh={onRefresh} />}
          {["queued", "ready", "failed", "stopped", "interrupted"].includes(job.state) && (
            <AgentChange key={job.id} kind="jobs" current={job} onChanged={onRefresh} />
          )}
          <LeadNotes key={`lead-${job.id}`} subject={{ jobId: job.id }} version={job.version} />
          <JobActions job={job} onRefresh={onRefresh} />
          {(job.archived || ["done", "failed", "stopped", "interrupted"].includes(job.state)) && (
            <div>
              <ArchiveButton job={job} onRefresh={onRefresh} />
            </div>
          )}
        </SheetContent>
      )}
    </Dialog>
  );
}
