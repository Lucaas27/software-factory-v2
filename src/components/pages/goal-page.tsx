"use client";

import { ArrowLeft, Send } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { newProjectProblem } from "../../goals/new-project";
import { goalPlan } from "../../goals/plan";
import { jobRef } from "../../jobs/model";
import {
  approveGoalPlan,
  cancelGoal,
  type GoalDetail,
  type GoalJob,
  type GoalPlan,
  sendGoalMessage,
  startGoalPhase,
  writeGoalPlan,
} from "../dashboard/api";
import {
  ArchiveGoalButton,
  GoalProgressBar,
  goalCount,
  goalHref,
  isFinished,
  progressTone,
  progressWords,
} from "../goals/goal-cards";
import { PhaseEditor, PlanEditor } from "../goals/plan-editor";
import { ProjectRepositoryCard } from "../goals/project-repository";
import { useGoal } from "../goals/use-goal";
import { PageHeader } from "../shell/app-shell";
import { useProject } from "../shell/project-context";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/field";
import { Markdown } from "../ui/markdown";
import { AgentChange } from "../work/agent-change";

function firstProblem(plan: GoalPlan): string | null {
  const checked = goalPlan.safeParse(plan);

  if (checked.success) {
    return null;
  }

  const issue = checked.error.issues[0];
  const job = issue?.path[0] === "jobs" && typeof issue.path[1] === "number" ? `Job ${issue.path[1] + 1}: ` : "";
  return `${job}${issue?.message ?? "the plan is not valid"}`;
}

export function GoalPage({ id }: { id: string }) {
  const { detail, error, live, refresh } = useGoal(id);
  const { repositories } = useProject();
  const router = useRouter();

  if (!detail) {
    return (
      <>
        <BackLink />
        {error ? (
          <p role="alert" className="text-sm text-danger">
            Could not load the goal. {error}
          </p>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            Loading the goal…
          </p>
        )}
      </>
    );
  }

  const repository = repositories.items.find((item) => item.id === detail.goal.repositoryId);

  return (
    <>
      <BackLink />
      <PageHeader
        title={detail.goal.title}
        description={`${
          repository ? `${repository.owner}/${repository.name} · ` : detail.goal.newProject ? "New project · " : ""
        }${live ? "live" : "refreshing every 20 seconds"}`}
        actions={
          <>
            <Badge tone={progressTone(detail.goal.progress)}>{progressWords[detail.goal.progress]}</Badge>
            {(detail.goal.archived || isFinished(detail.goal)) && (
              <ArchiveGoalButton goal={detail.goal} onChanged={() => router.push("/work")} />
            )}
          </>
        }
      />
      <PhaseNotice goal={detail.goal} onChanged={refresh} />
      {detail.goal.description && (
        <Markdown className="mb-6 max-w-3xl text-sm text-muted-foreground">{detail.goal.description}</Markdown>
      )}
      {detail.goal.state === "draft" && (
        <div className="mb-6 flex max-w-md flex-col gap-3">
          <AgentChange key={detail.goal.id} kind="goals" current={detail.goal} onChanged={refresh} />
          <p className="m-0 text-xs text-muted-foreground">
            Planner:{" "}
            {detail.goal.planner
              ? `${detail.goal.planner.provider}${detail.goal.planner.model ? `, ${detail.goal.planner.model}` : ""}`
              : "the same agent"}
          </p>
          <AgentChange
            key={`planner-${detail.goal.id}-${detail.goal.planner?.provider ?? ""}`}
            kind="planner"
            current={{ id: detail.goal.id, ...(detail.goal.planner ?? { provider: detail.goal.provider }) }}
            planner={detail.goal.planner ?? null}
            onChanged={refresh}
          />
        </div>
      )}
      {detail.goal.state === "draft" && detail.goal.discussing ? (
        <div className="flex max-w-3xl flex-col gap-4">
          <GoalChat detail={detail} />
          <Discussion detail={detail} />
        </div>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <PlanSection key={detail.goal.id} detail={detail} />
          <GoalChat detail={detail} />
        </div>
      )}
    </>
  );
}

function BackLink() {
  return (
    <Link href="/work" className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground no-underline">
      <ArrowLeft className="size-4" aria-hidden />
      Work
    </Link>
  );
}

/** Under the chat while a new project is still being talked through. */
function Discussion({ detail }: { detail: GoalDetail }) {
  const { goal } = detail;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function act(action: (id: string) => Promise<void>, failure: string) {
    setPending(true);
    setError(null);

    try {
      await action(goal.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : failure);
    } finally {
      setPending(false);
    }
  }

  const thinking = goal.progress === "planning";

  return (
    <div className="flex flex-col gap-2">
      <p role="status" className="m-0 text-sm text-muted-foreground">
        {thinking
          ? "The planner is thinking. Its reply appears above, usually within a minute or two."
          : goal.progress === "plan_failed"
            ? "The planner stopped without replying. Send a message to try again."
            : "Reply above, or ask for the plan when you are happy."}
      </p>
      {error && (
        <p role="alert" className="m-0 text-sm text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          disabled={pending || thinking}
          onClick={() => void act(writeGoalPlan, "The plan could not be requested.")}
        >
          Write the plan
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => {
            if (window.confirm("Cancel this goal?")) {
              void act(cancelGoal, "The goal could not be cancelled.");
            }
          }}
        >
          Cancel goal
        </Button>
      </div>
    </div>
  );
}

/** What approving does to the goal's GitHub issues: which are left out, and which held jobs are replaced. */
export function PlanIssues({ issues, plan }: { issues: NonNullable<GoalDetail["issues"]>; plan: GoalPlan }) {
  if (issues.length === 0) {
    return null;
  }

  // A plan split into phases has no jobs yet: an issue counts as covered when a phase names it as "#123".
  const mentioned = (plan.phases ?? []).flatMap((phase) =>
    [...`${phase.title} ${phase.description}`.matchAll(/#(\d+)/g)].map((match) => Number(match[1])),
  );
  const covered = new Set([...plan.jobs.flatMap((job) => job.issues), ...mentioned]);
  const left = issues.filter((issue) => !covered.has(issue.number));
  const replaced = issues.flatMap((issue) =>
    covered.has(issue.number) && issue.replaces ? [`#${issue.replaces}`] : [],
  );

  return (
    <div className="flex flex-col gap-1 rounded-md border border-border bg-card p-3 text-sm">
      <span>
        The plan covers {issues.length - left.length} of {issues.length} GitHub issues.
      </span>
      {left.length > 0 && (
        <span className="text-warning">
          Left out:{" "}
          {left.map((issue, at) => (
            <span key={issue.number}>
              {at > 0 && ", "}
              <a href={issue.url} target="_blank" rel="noreferrer" title={issue.title}>
                #{issue.number}
              </a>
            </span>
          ))}
        </span>
      )}
      {replaced.length > 0 && <span>Approving replaces the held jobs {replaced.join(", ")}.</span>}
    </div>
  );
}

function PlanSection({ detail }: { detail: GoalDetail }) {
  const stored = detail.plan;
  const [draft, setDraft] = useState<GoalPlan | null>(stored?.plan ?? null);
  const [basedOn, setBasedOn] = useState<number | null>(stored?.id ?? null);
  const [edited, setEdited] = useState(false);
  // Jobs from GitHub issues start held, as imported issues do.
  const [held, setHeld] = useState((detail.issues?.length ?? 0) > 0);
  const [pending, setPending] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [approved, setApproved] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const { goal } = detail;
  const editable = goal.state === "draft" && goal.progress === "plan_ready" && !approved;
  const newer = stored !== null && stored.id !== basedOn;

  // A new plan from the planner replaces the shown one, unless the person has edited it.
  useEffect(() => {
    if (stored && stored.id !== basedOn && !edited) {
      setDraft(stored.plan);
      setBasedOn(stored.id);
    }
  }, [stored, basedOn, edited]);

  function change(plan: GoalPlan) {
    setDraft(plan);
    setEdited(true);
  }

  async function approve() {
    if (!draft) {
      return;
    }

    setPending(true);
    setMessage(null);

    try {
      const { jobIds: ids, goalIds } = await approveGoalPlan(goal.id, draft, held);
      setApproved(true);
      setMessage(
        draft.phases
          ? `Approved. ${goalIds.length} phases were created; the first is being planned.`
          : `Approved. ${ids.length} job${ids.length === 1 ? " was" : "s were"} added to Work${
              held ? " and held until you release them" : ""
            }.`,
      );
      setEdited(false);
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "The plan could not be approved.");
    } finally {
      setPending(false);
    }
  }

  async function cancel() {
    setPending(true);
    setMessage(null);

    try {
      await cancelGoal(goal.id);
      setConfirmCancel(false);
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "The goal could not be cancelled.");
    } finally {
      setPending(false);
    }
  }

  const creating = goal.newProject === true && goal.state === "draft";
  const problem = draft ? (firstProblem(draft) ?? (creating ? newProjectProblem(draft) : null)) : null;

  return (
    <section aria-labelledby="plan-heading" className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="plan-heading" className="m-0 font-mono text-base font-semibold">
          Plan
        </h2>
        {goal.state === "approved" && (
          <span className="flex min-w-48 flex-1 items-center gap-2 text-xs text-muted-foreground sm:max-w-xs">
            <GoalProgressBar goal={goal} />
            <span className="shrink-0">
              {goalCount(goal).done}/{goalCount(goal).total} {goalCount(goal).unit} done
            </span>
          </span>
        )}
      </div>
      {!draft && goal.progress === "planning" && (
        <p
          role="status"
          className="m-0 rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground"
        >
          The planner is {goal.newProject ? "" : "reading the repository and "}writing a plan. It shows up here as soon
          as it is ready.
        </p>
      )}
      {!draft && goal.progress === "plan_failed" && (
        <p role="alert" className="m-0 rounded-lg border border-danger/40 p-6 text-sm">
          The planner stopped without a plan. Send it a message to try again, or cancel the goal.
        </p>
      )}
      {draft && (
        <>
          {newer && edited && (
            <div
              role="status"
              className="flex flex-wrap items-center gap-3 rounded-md border border-info/40 p-3 text-sm"
            >
              The planner wrote a new plan. Your edits are kept until you load it.
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setDraft(stored.plan);
                  setBasedOn(stored.id);
                  setEdited(false);
                }}
              >
                Load the new plan
              </Button>
            </div>
          )}
          {goal.state === "draft" && goal.progress === "planning" && (
            <p role="status" className="m-0 text-sm text-muted-foreground">
              The planner is rewriting this plan.
            </p>
          )}
          <Markdown className="text-sm">{draft.summary}</Markdown>
          {creating && draft.repository && (
            <ProjectRepositoryCard
              repository={draft.repository}
              readOnly={!editable}
              onChange={(next) => change({ ...draft, repository: next })}
            />
          )}
          {goal.state === "draft" && <PlanIssues issues={detail.issues ?? []} plan={draft} />}
          {draft.phases ? (
            <PhaseEditor plan={draft} onChange={change} readOnly={!editable} />
          ) : (
            !(goal.state === "approved" && (detail.jobs?.length ?? 0) > 0) && (
              <PlanEditor key={basedOn} plan={draft} onChange={change} readOnly={!editable} />
            )
          )}
        </>
      )}
      {message && (
        <p role="status" className="m-0 text-sm">
          {message}
        </p>
      )}
      {goal.state === "draft" && (
        <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
          {draft && (
            <>
              <Button disabled={!editable || pending || problem !== null} onClick={() => void approve()}>
                {creating ? "Create repository and jobs" : draft.phases ? "Approve the split" : "Approve plan"}
              </Button>
              {!draft.phases && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={held} onChange={(event) => setHeld(event.target.checked)} />
                  Hold the jobs until I release them
                </label>
              )}
            </>
          )}
          <span className="ml-auto flex items-center gap-2">
            {confirmCancel ? (
              <>
                <span className="text-sm">Cancel this goal?</span>
                <Button size="sm" variant="danger" disabled={pending} onClick={() => void cancel()}>
                  Yes, cancel
                </Button>
                <Button size="sm" variant="outline" disabled={pending} onClick={() => setConfirmCancel(false)}>
                  No
                </Button>
              </>
            ) : (
              <Button size="sm" variant="outline" disabled={pending} onClick={() => setConfirmCancel(true)}>
                Cancel goal
              </Button>
            )}
          </span>
          {problem && editable && (
            <p role="alert" className="m-0 w-full text-sm text-danger">
              {problem}
            </p>
          )}
        </div>
      )}
      {goal.state === "approved" && (detail.jobs?.length ?? 0) > 0 && <GoalJobs jobs={detail.jobs ?? []} />}
      {goal.state === "approved" && (detail.children?.length ?? 0) > 0 && (
        <GoalPhases children={detail.children ?? []} />
      )}
      {goal.state === "approved" && (detail.jobs?.length ?? 0) > 0 && (
        <p className="m-0 text-sm text-muted-foreground">
          The jobs are on the <Link href="/work">Work</Link> board. Finished jobs wait in the{" "}
          <Link href="/review">Review Queue</Link>.
        </p>
      )}
    </section>
  );
}

/** After a split is approved: each phase with where it stands. */
function GoalPhases({ children }: { children: NonNullable<GoalDetail["children"]> }) {
  return (
    <ol className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Phases of this goal">
      {children.map((phase, index) => (
        <li
          key={phase.id}
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card p-3 text-sm"
        >
          <span className="font-mono text-xs text-muted-foreground">{index + 1}</span>
          <Link href={goalHref(phase)} className="font-medium">
            {phase.title}
          </Link>
          <Badge tone={progressTone(phase.progress)}>{progressWords[phase.progress]}</Badge>
          {phase.jobs.total > 0 && (
            <span className="ml-auto text-xs text-muted-foreground">
              {phase.jobs.done}/{phase.jobs.total} jobs done
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}

/** On a phase: which one it is, and a way to start its planning before the one before it is finished. */
function PhaseNotice({ goal, onChanged }: { goal: GoalDetail["goal"]; onChanged: () => void | Promise<void> }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!goal.parent) {
    return null;
  }

  async function start() {
    setPending(true);
    setError(null);

    try {
      await startGoalPhase(goal.id);
      await onChanged();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not start planning.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mb-6 flex max-w-xl flex-col gap-2 rounded-md border border-border bg-card p-3 text-sm">
      <span>
        Phase {goal.parent.phase} of {goal.parent.of} of{" "}
        <Link href={goalHref({ id: goal.parent.id })}>{goal.parent.title}</Link>.
      </span>
      {goal.progress === "waiting" && (
        <>
          <span className="text-muted-foreground">
            Planning starts by itself once the phase before it is finished, so its plan is based on the real code.
          </span>
          <div>
            <Button size="sm" variant="outline" disabled={pending} onClick={() => void start()}>
              Start planning now
            </Button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="m-0 text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

const stateWords: Record<string, string> = {
  queued: "Queued",
  claimed: "Running",
  working: "Running",
  waiting: "Has a question",
  verifying: "Checking",
  ready: "Ready for review",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
  interrupted: "Interrupted",
};

/** After approval: the goal's jobs in plan order, with where each one is and what it waits for. */
function GoalJobs({ jobs }: { jobs: GoalJob[] }) {
  const refs = new Map(jobs.map((job) => [job.id, jobRef(job)]));

  return (
    <ol className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Jobs of this goal">
      {jobs.map((job) => (
        <li key={job.id}>
          <Link
            href={`/work#job-${job.id}`}
            className="flex flex-col gap-1 rounded-lg border border-border bg-card p-3 text-sm no-underline hover:border-primary/60"
          >
            <span className="flex items-center gap-2">
              <span className="inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-muted px-1.5 font-mono text-xs">
                #{job.number}
              </span>
              <span className="min-w-0 flex-1 truncate font-medium">{job.title}</span>
              <Badge
                tone={
                  job.state === "done"
                    ? "success"
                    : job.state === "ready" || job.state === "waiting"
                      ? "warning"
                      : ["failed", "stopped", "interrupted"].includes(job.state)
                        ? "danger"
                        : "info"
                }
              >
                {job.held && job.state === "queued" ? "Held" : (stateWords[job.state] ?? job.state)}
              </Badge>
            </span>
            {job.dependsOn.length > 0 && (
              <span className="pl-8 text-xs text-muted-foreground">
                Waits for {job.dependsOn.map((id) => refs.get(id) ?? "another job").join(", ")}
              </span>
            )}
          </Link>
        </li>
      ))}
    </ol>
  );
}

function GoalChat({ detail }: { detail: GoalDetail }) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const open = detail.goal.state === "draft";
  const count = detail.messages.length;

  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [count]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = text.trim();

    if (!value) {
      return;
    }

    setPending(true);
    setError(null);

    try {
      await sendGoalMessage(detail.goal.id, value);
      setText("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The message could not be sent.");
    } finally {
      setPending(false);
    }
  }

  return (
    <aside aria-labelledby="chat-heading" className="flex min-h-80 flex-col rounded-lg border border-border bg-card">
      <h2 id="chat-heading" className="m-0 border-b border-border px-4 py-3 font-mono text-sm font-semibold">
        Talk to the planner
      </h2>
      <div className="flex max-h-[28rem] flex-1 flex-col gap-3 overflow-y-auto p-4" aria-live="polite">
        {detail.messages.length === 0 && (
          <p className="m-0 text-sm text-muted-foreground">
            {detail.goal.discussing
              ? "The planner replies here with a few questions about your idea."
              : "Ask for changes in plain words. The planner writes a new plan after each message."}
          </p>
        )}
        {detail.messages.map((message) => (
          <div
            key={message.id}
            className={
              message.author === "you"
                ? "ml-6 rounded-lg bg-primary/15 p-3 text-sm"
                : "mr-6 rounded-lg bg-muted p-3 text-sm"
            }
          >
            <span className="mb-1 block text-xs font-medium text-muted-foreground">
              {message.author === "you" ? "You" : "Planner"}
            </span>
            <Markdown>{message.text}</Markdown>
          </div>
        ))}
        <div ref={end} />
      </div>
      {open ? (
        <form className="flex flex-col gap-2 border-t border-border p-3" onSubmit={(event) => void send(event)}>
          <Textarea
            aria-label="Message to the planner"
            value={text}
            rows={3}
            maxLength={4_000}
            disabled={pending}
            placeholder={
              detail.goal.discussing ? "Just me for now, as a web app" : "Split the export into CSV first, JSON later"
            }
            onChange={(event) => setText(event.target.value)}
          />
          {error && (
            <p role="alert" className="m-0 text-sm text-danger">
              {error}
            </p>
          )}
          <Button type="submit" size="sm" className="self-end" disabled={pending || !text.trim()}>
            <Send />
            {pending ? "Sending…" : "Send"}
          </Button>
        </form>
      ) : (
        <p className="m-0 border-t border-border p-3 text-xs text-muted-foreground">
          The chat closes once the plan is approved or the goal is cancelled.
        </p>
      )}
    </aside>
  );
}
