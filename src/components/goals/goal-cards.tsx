"use client";

import { Check, ChevronDown, ChevronRight, Circle, CircleDot, Target } from "lucide-react";
import Link from "next/link";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { NEW_PROJECT_ID } from "../../goals/new-project";
import { maxGoalIssues } from "../../goals/plan";
import type { Repository } from "../../repositories/model";
import {
  createGoal,
  type GoalSummary,
  listGoals,
  listRepositoryIssues,
  type RepositoryIssue,
  setGoalArchived,
} from "../dashboard/api";
import { IssuePicker } from "../dashboard/import-issues";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Field, Input, Select, Textarea } from "../ui/field";
import { ModelFields } from "../work/model-fields";
import { ProviderOptions, useProviderChoice } from "../worker-settings/enabled-providers";

export const progressWords: Record<GoalSummary["progress"], string> = {
  waiting: "Waiting for the phase before",
  discussing: "Waiting for your reply",
  planning: "Planning",
  plan_ready: "Plan ready for you",
  plan_failed: "Planning failed",
  running: "Building",
  needs_review: "Needs your review",
  done: "Done",
  cancelled: "Cancelled",
};

export function progressTone(progress: GoalSummary["progress"]) {
  return progress === "plan_ready" || progress === "needs_review" || progress === "discussing"
    ? ("warning" as const)
    : progress === "plan_failed"
      ? ("danger" as const)
      : progress === "done"
        ? ("success" as const)
        : progress === "cancelled"
          ? ("default" as const)
          : ("info" as const);
}

/** Where a goal stands, in words. What the lead agent deals with does not wait for the person. */
export function goalStatus(goal: Pick<GoalSummary, "progress" | "withLead">) {
  return goal.withLead
    ? { words: "With the lead agent", tone: "info" as const }
    : { words: progressWords[goal.progress], tone: progressTone(goal.progress) };
}

export function goalHref(goal: Pick<GoalSummary, "id">): string {
  return `/goals/${encodeURIComponent(goal.id)}`;
}

/** Goals for the chosen repository; refreshes every 15 seconds while shown. */
export function useGoals(repositoryId: string, archived = false) {
  const [goals, setGoals] = useState<GoalSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      setGoals(await listGoals(repositoryId || undefined, archived));
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The goals could not be read.");
    } finally {
      setLoaded(true);
    }
  }, [repositoryId, archived]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  return { goals, loaded, error, refresh };
}

/** How far a goal is: its jobs, or for a goal that was split, its phases. */
export function goalCount(goal: GoalSummary): { done: number; total: number; unit: "jobs" | "phases" } {
  return goal.phases
    ? { ...goal.phases, unit: "phases" }
    : { done: goal.jobs.done, total: goal.jobs.total, unit: "jobs" };
}

export function GoalProgressBar({ goal }: { goal: GoalSummary }) {
  const { done, total, unit } = goalCount(goal);
  const share = total === 0 ? 0 : Math.round((done / total) * 100);

  return (
    <div
      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      role="progressbar"
      aria-label={`${goal.title}: ${done} of ${total} ${unit} done`}
      aria-valuenow={share}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${share}%` }} />
    </div>
  );
}

export function isFinished(goal: GoalSummary): boolean {
  return goal.progress === "done" || goal.progress === "cancelled";
}

export function ArchiveGoalButton({ goal, onChanged }: { goal: GoalSummary; onChanged: () => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <span className="inline-flex items-center gap-2">
      <Button
        size="sm"
        variant="ghost"
        disabled={pending}
        onClick={async () => {
          setPending(true);
          setError(null);

          try {
            await setGoalArchived(goal.id, !goal.archived);
            onChanged();
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : "Could not change the goal.");
          } finally {
            setPending(false);
          }
        }}
      >
        {goal.archived ? "Restore" : "Archive"}
      </Button>
      {error && (
        <span role="alert" className="text-xs text-danger">
          {error}
        </span>
      )}
    </span>
  );
}

/** The planner jobs of phases whose turn has not come: the goal card lists those phases, so the board does not. */
export function waitingPlannerJobs(goals: readonly GoalSummary[]): Set<string> {
  return new Set(
    goals.flatMap((goal) => (goal.progress === "waiting" && goal.plannerJobId ? [goal.plannerJobId] : [])),
  );
}

/** What to say about a goal that has no jobs yet. */
function draftNote(goal: GoalSummary): string {
  if (goal.discussing) {
    return "Being talked through";
  }
  if (goal.progress === "plan_ready" && goal.withLead) {
    return "No jobs yet: the lead agent checks the plan";
  }
  if (goal.progress === "plan_ready") {
    return "No jobs yet: the plan needs your approval";
  }
  if (goal.progress === "plan_failed") {
    return "No jobs yet: planning failed";
  }
  return goal.progress === "waiting" ? "Waiting for the phase before" : "No jobs yet: the planner is working";
}

// The person's choice to fold the goals away, kept on this device.
const foldedKey = "factory.goalsFolded";

function phaseStatus(phase: GoalSummary): string {
  if (phase.progress === "waiting") {
    return "Waiting";
  }
  const { words } = goalStatus(phase);
  return phase.progress === "running" ? `${words} ${phase.jobs.done}/${phase.jobs.total}` : words;
}

/** A goal that was split: its own progress, then its phases in order, each opening that phase. */
function SplitGoalCard({
  goal,
  phases,
  repository,
}: {
  goal: GoalSummary;
  phases: GoalSummary[];
  repository: Repository | undefined;
}) {
  const current = phases.find((phase) => !isFinished(phase));
  const shown = current ?? goal;
  const { done, total } = goalCount(goal);

  return (
    <div className="flex w-full flex-col gap-2 rounded-lg border border-border bg-card p-4 text-card-foreground">
      <Link href={goalHref(goal)} className="flex flex-col gap-2 text-card-foreground no-underline">
        <div className="flex items-start justify-between gap-2">
          <span className="flex min-w-0 items-center gap-2 font-medium">
            <Target className="size-4 shrink-0 text-primary" aria-hidden />
            <span className="truncate">{goal.title}</span>
          </span>
          <Badge tone={goalStatus(shown).tone}>{goalStatus(shown).words}</Badge>
        </div>
        <GoalProgressBar goal={goal} />
        <span className="text-xs text-muted-foreground">
          {done} of {total} phases done
          {repository ? ` · ${repository.owner}/${repository.name}` : ""}
        </span>
      </Link>
      <ol className="m-0 list-none p-0 lg:columns-2 lg:gap-x-6">
        {phases.map((phase) => {
          const Icon = phase.progress === "done" ? Check : phase === current ? CircleDot : Circle;

          return (
            <li key={phase.id} className="break-inside-avoid">
              <Link
                href={goalHref(phase)}
                aria-current={phase === current ? "step" : undefined}
                className={
                  "flex items-center gap-2 rounded-md px-2 py-2 text-sm no-underline hover:bg-muted " +
                  (phase === current ? "bg-muted font-medium text-card-foreground" : "text-muted-foreground")
                }
              >
                <Icon className={`size-4 shrink-0 ${phase === current ? "text-primary" : ""}`} aria-hidden />
                <span className="shrink-0">{phase.parent!.phase}</span>
                <span className="min-w-0 flex-1 truncate">{phase.title}</span>
                <span className="shrink-0 text-xs">{phaseStatus(phase)}</span>
              </Link>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** "Active goals" on the Work page: one card per goal that is not finished, with its progress. */
export function ActiveGoals({
  goals,
  repositories,
  archived = false,
  onChanged,
}: {
  goals: GoalSummary[];
  repositories: Repository[];
  archived?: boolean;
  onChanged: () => void;
}) {
  const [showFinished, setShowFinished] = useState(false);
  const [folded, setFolded] = useState(false);
  useEffect(() => setFolded(window.localStorage.getItem(foldedKey) === "true"), []);
  const fold = () => {
    window.localStorage.setItem(foldedKey, String(!folded));
    setFolded(!folded);
  };
  // The phases of a split goal are listed inside its card. One whose split goal is not listed stands on its own.
  const listed = new Set(goals.map((goal) => goal.id));
  const phasesOf = (id: string) =>
    goals.filter((goal) => goal.parent?.id === id).sort((a, b) => a.parent!.phase - b.parent!.phase);
  const top = goals.filter((goal) => !goal.parent || !listed.has(goal.parent.id));
  const finished = top.filter(isFinished);
  // A split goal takes a whole row, so those come first and leave no holes among the smaller cards.
  const active = (archived || showFinished ? top : top.filter((goal) => !finished.includes(goal))).toSorted(
    (a, b) => Math.sign(phasesOf(b.id).length) - Math.sign(phasesOf(a.id).length),
  );

  if (goals.length === 0) {
    return null;
  }

  // Said on the folded heading, so folding never hides that something is waiting for the person.
  const needYou = goals.filter(
    (goal) => goalStatus(goal).tone === "warning" || (goal.progress === "plan_failed" && !goal.withLead),
  ).length;
  const Chevron = folded ? ChevronRight : ChevronDown;

  return (
    <section aria-labelledby="active-goals" className="mb-6">
      <div className="mb-3 flex items-center gap-3">
        <h2 id="active-goals" className="m-0 font-mono text-sm font-semibold text-muted-foreground">
          <button
            type="button"
            aria-expanded={!folded}
            onClick={fold}
            className="flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 font-[inherit] text-inherit"
          >
            <Chevron className="size-4" aria-hidden />
            {archived ? "Archived goals" : showFinished ? "All goals" : "Active goals"}
            {folded && ` (${active.length})`}
          </button>
        </h2>
        {folded && needYou > 0 && <Badge tone="warning">{needYou} waiting for you</Badge>}
        {!folded && !archived && finished.length > 0 && (
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent p-0 text-xs text-primary"
            onClick={() => setShowFinished(!showFinished)}
          >
            {showFinished ? "Hide finished" : `Show ${finished.length} finished`}
          </button>
        )}
      </div>
      {!folded && active.length === 0 && <p className="m-0 text-sm text-muted-foreground">No active goals.</p>}
      <div className={folded ? "hidden" : "grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3"}>
        {active.map((goal) => {
          const repository = repositories.find((item) => item.id === goal.repositoryId);
          const phases = phasesOf(goal.id);

          if (phases.length > 0) {
            return (
              <div key={goal.id} className="col-span-full flex min-w-0 flex-col items-start gap-1">
                <SplitGoalCard goal={goal} phases={phases} repository={repository} />
                {(archived || isFinished(goal)) && <ArchiveGoalButton goal={goal} onChanged={onChanged} />}
              </div>
            );
          }

          return (
            <div key={goal.id} className="flex min-w-0 flex-col items-start gap-1">
              <Link
                href={goalHref(goal)}
                className={
                  "flex w-full flex-col gap-2 rounded-lg border border-border bg-card p-4 text-card-foreground " +
                  "no-underline hover:border-primary/60"
                }
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2 font-medium">
                    <Target className="size-4 shrink-0 text-primary" aria-hidden />
                    <span className="truncate">{goal.title}</span>
                  </span>
                  <Badge tone={goalStatus(goal).tone}>{goalStatus(goal).words}</Badge>
                </div>
                <GoalProgressBar goal={goal} />
                <span className="text-xs text-muted-foreground">
                  {goal.state === "draft"
                    ? draftNote(goal)
                    : `${goalCount(goal).done} of ${goalCount(goal).total} ${goalCount(goal).unit} done`}
                  {repository ? ` · ${repository.owner}/${repository.name}` : goal.newProject ? " · New project" : ""}
                </span>
              </Link>
              {(archived || isFinished(goal)) && <ArchiveGoalButton goal={goal} onChanged={onChanged} />}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function NewGoalDialog({
  open,
  onOpenChange,
  repositories,
  defaultRepositoryId,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repositories: Repository[];
  defaultRepositoryId: string | null;
  onCreated: (goal: GoalSummary) => void;
}) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [provider, setProvider, providerOptions] = useProviderChoice("claude");
  const [ownPlanner, setOwnPlanner] = useState(false);
  const [product, setProduct] = useState(false);
  const [plannerProvider, setPlannerProvider] = useState("claude");
  const [repositoryId, setRepositoryId] = useState(defaultRepositoryId ?? "");
  const [issues, setIssues] = useState<RepositoryIssue[] | null>(null);
  const [chosen, setChosen] = useState<number[]>([]);
  const repository = repositories.find((item) => item.id === repositoryId);
  const newProject = repositoryId === NEW_PROJECT_ID;

  // Each opening starts afresh, on the repository being looked at.
  useEffect(() => {
    if (open) {
      setRepositoryId(defaultRepositoryId ?? "");
      setIssues(null);
      setChosen([]);
      setMessage(null);
      setOwnPlanner(false);
      setProduct(false);
    }
  }, [open, defaultRepositoryId]);

  async function loadIssues() {
    if (!repository) {
      return;
    }

    setPending(true);
    setMessage(null);

    try {
      setIssues((await listRepositoryIssues(repository)).issues);
      setChosen([]);
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not load issues.");
    } finally {
      setPending(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setPending(true);
    setMessage(null);

    try {
      const goal = await createGoal({
        ...(newProject ? { newProject: true as const } : { repositoryId }),
        title:
          String(form.get("title") ?? "").trim() ||
          `Plan ${chosen.length} GitHub issue${chosen.length === 1 ? "" : "s"}`,
        description: String(form.get("description") ?? "").trim(),
        provider: String(form.get("provider") ?? "claude") as "claude" | "codex" | "copilot",
        ...(form.get("model") ? { model: String(form.get("model")) } : {}),
        ...(form.get("effort") ? { effort: String(form.get("effort")) } : {}),
        ...(ownPlanner
          ? {
              planner: {
                provider: plannerProvider as "claude" | "codex" | "copilot",
                ...(form.get("plannermodel") ? { model: String(form.get("plannermodel")) } : {}),
                ...(form.get("plannereffort") ? { effort: String(form.get("plannereffort")) } : {}),
              },
            }
          : {}),
        ...(chosen.length ? { issues: chosen } : {}),
        ...(product && !newProject ? { product: true as const } : {}),
      });
      onOpenChange(false);
      onCreated(goal);
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "The goal could not be saved.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New goal</DialogTitle>
          <DialogDescription>
            {newProject
              ? "Describe your idea. You talk it through with an agent, then ask it for a plan. No repository is " +
                "created and nothing is built until you approve."
              : "Describe what you want. An agent reads the repository and proposes a list of jobs. Nothing is built " +
                "until you approve the plan."}
          </DialogDescription>
        </DialogHeader>
        <form id="new-goal" className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
          <Field label="Repository">
            <Select
              name="repositoryId"
              required
              value={repositoryId}
              disabled={pending}
              onChange={(event) => {
                setRepositoryId(event.target.value);
                setIssues(null);
                setChosen([]);
              }}
            >
              <option value="" disabled>
                Choose a repository
              </option>
              <option value={NEW_PROJECT_ID}>New project (no repository yet)</option>
              {repositories.map((repository) => (
                <option key={repository.id} value={repository.id}>
                  {repository.owner}/{repository.name}
                </option>
              ))}
            </Select>
          </Field>
          {repository?.provider === "github" && (
            <div className="flex flex-col gap-2">
              {issues === null ? (
                <Button variant="outline" className="self-start" disabled={pending} onClick={() => void loadIssues()}>
                  Add GitHub issues
                </Button>
              ) : issues.length === 0 ? (
                <p className="m-0 text-sm text-muted-foreground">No open issues.</p>
              ) : (
                <>
                  <IssuePicker
                    any
                    limit={maxGoalIssues}
                    issues={issues}
                    chosen={chosen}
                    pending={pending}
                    onChange={setChosen}
                  />
                  <span className="text-xs text-muted-foreground">
                    {chosen.length} chosen, at most {maxGoalIssues}. The planner refines them into jobs.
                  </span>
                </>
              )}
            </div>
          )}
          <Field label="Goal" hint={chosen.length ? "Optional when you add issues." : undefined}>
            <Input
              name="title"
              required={chosen.length === 0}
              maxLength={300}
              placeholder="Let people export their data"
              disabled={pending}
            />
          </Field>
          <Field label="Details" hint="What it should do, for whom, and anything the planner must know.">
            <Textarea name="description" maxLength={20_000} rows={6} disabled={pending} />
          </Field>
          {!newProject && (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={product}
                disabled={pending}
                onChange={(event) => setProduct(event.target.checked)}
              />
              <span>
                Start with a product brief
                <span className="block text-xs text-muted-foreground">
                  Describe what the product should do and look like. You get a one-page brief and the goals that build
                  it, to approve before anything is planned.
                </span>
              </span>
            </label>
          )}
          <Field label="Agent" hint="Builds the jobs, and plans them too unless you choose a separate planner below.">
            <Select
              name="provider"
              value={provider}
              disabled={pending}
              onChange={(event) => setProvider(event.target.value)}
            >
              <ProviderOptions options={providerOptions} />
            </Select>
          </Field>
          <ModelFields provider={provider} disabled={pending} />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={ownPlanner}
              disabled={pending}
              onChange={(event) => {
                setOwnPlanner(event.target.checked);
                setPlannerProvider(provider);
              }}
            />
            Plan with a different agent or model
          </label>
          {ownPlanner && (
            <>
              <Field label="Planner agent">
                <Select
                  value={plannerProvider}
                  disabled={pending}
                  onChange={(event) => setPlannerProvider(event.target.value)}
                >
                  <ProviderOptions options={providerOptions} />
                </Select>
              </Field>
              <ModelFields key={plannerProvider} provider={plannerProvider} prefix="planner" disabled={pending} />
            </>
          )}
          {message && (
            <p role="alert" className="m-0 text-sm text-danger">
              {message}
            </p>
          )}
        </form>
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" form="new-goal" disabled={pending || (!newProject && repositories.length === 0)}>
            {pending ? "Saving…" : newProject ? "Start talking" : "Start planning"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
