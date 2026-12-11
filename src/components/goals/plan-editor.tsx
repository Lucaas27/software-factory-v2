"use client";

import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";
import { moveJob, removeJob, toggleDependency, updateJob } from "../../goals/edit";
import { cn } from "../../lib/cn";
import type { GoalPlan, PlannedJob } from "../dashboard/api";
import { Button } from "../ui/button";
import { Field, Input, Select, Textarea } from "../ui/field";
import { Markdown } from "../ui/markdown";
import { changeTypes } from "../work/new-job-dialog";

/** The planner's jobs in order, editable before approval. "Waits for" chips toggle dependencies. */
export function PlanEditor({
  plan,
  onChange,
  readOnly,
}: {
  plan: GoalPlan;
  onChange: (plan: GoalPlan) => void;
  readOnly: boolean;
}) {
  return (
    <ol className="m-0 flex list-none flex-col gap-3 p-0">
      {plan.jobs.map((job, index) => (
        <li key={index} className="rounded-lg border border-border bg-card p-4">
          <PlannedJobCard job={job} index={index} plan={plan} readOnly={readOnly} onChange={onChange} />
        </li>
      ))}
    </ol>
  );
}

/** A plan that splits the goal: its phases in order, each becoming a goal of its own, editable before approval. */
export function PhaseEditor({
  plan,
  onChange,
  readOnly,
}: {
  plan: GoalPlan;
  onChange: (plan: GoalPlan) => void;
  readOnly: boolean;
}) {
  const phases = plan.phases ?? [];
  const set = (index: number, next: Partial<(typeof phases)[number]>) =>
    onChange({
      ...plan,
      phases: phases.map((phase, at) => (at === index ? { ...phase, ...next } : phase)),
    });

  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-sm text-muted-foreground">
        This goal is split into phases. Each becomes a goal of its own, planned in detail after the one before it is
        finished.
      </p>
      <ol className="m-0 flex list-none flex-col gap-3 p-0">
        {phases.map((phase, index) => (
          <li key={index} className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
            {readOnly ? (
              <>
                <h3 className="m-0 text-base font-medium">
                  {index + 1}. {phase.title}
                </h3>
                <Markdown className="text-sm">{phase.description}</Markdown>
              </>
            ) : (
              <>
                <Input
                  aria-label={`Phase ${index + 1} title`}
                  value={phase.title}
                  maxLength={300}
                  onChange={(event) => set(index, { title: event.target.value })}
                />
                <Textarea
                  aria-label={`Phase ${index + 1} description`}
                  value={phase.description}
                  rows={4}
                  maxLength={20_000}
                  onChange={(event) => set(index, { description: event.target.value })}
                />
              </>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

function PlannedJobCard({
  job,
  index,
  plan,
  readOnly,
  onChange,
}: {
  job: PlannedJob;
  index: number;
  plan: GoalPlan;
  readOnly: boolean;
  onChange: (plan: GoalPlan) => void;
}) {
  const others = plan.jobs.map((other, at) => ({ title: other.title, at })).filter(({ at }) => at !== index);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start gap-2">
        <span
          className="mt-1.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-xs"
          aria-hidden
        >
          {index + 1}
        </span>
        {readOnly ? (
          <h3 className="m-0 mt-1 flex-1 text-base font-medium">{job.title}</h3>
        ) : (
          <Input
            aria-label={`Job ${index + 1} title`}
            value={job.title}
            maxLength={300}
            onChange={(event) => onChange(updateJob(plan, index, { title: event.target.value }))}
            className="flex-1 font-medium"
          />
        )}
        {!readOnly && (
          <div className="flex shrink-0 gap-1">
            <Button
              variant="ghost"
              size="icon"
              className="size-9"
              aria-label={`Move job ${index + 1} up`}
              disabled={index === 0}
              onClick={() => onChange(moveJob(plan, index, index - 1))}
            >
              <ArrowUp />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-9"
              aria-label={`Move job ${index + 1} down`}
              disabled={index === plan.jobs.length - 1}
              onClick={() => onChange(moveJob(plan, index, index + 1))}
            >
              <ArrowDown />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-9"
              aria-label={`Remove job ${index + 1}`}
              disabled={plan.jobs.length === 1}
              onClick={() => onChange(removeJob(plan, index))}
            >
              <Trash2 />
            </Button>
          </div>
        )}
      </div>
      {job.issues.length > 0 && (
        <p className="m-0 flex flex-wrap gap-1.5 text-xs text-muted-foreground">
          {job.issues.map((number) => (
            <span key={number} className="rounded-full bg-muted px-2 py-0.5 font-mono">
              Issue #{number}
            </span>
          ))}
        </p>
      )}
      {readOnly ? (
        <>
          {job.description && <Markdown className="text-sm text-muted-foreground">{job.description}</Markdown>}
          {job.acceptanceCriteria.length > 0 && (
            <ul className="m-0 pl-5 text-sm">
              {job.acceptanceCriteria.map((item, at) => (
                <li key={at}>{item}</li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <div className="grid gap-3 md:grid-cols-[1fr_12rem]">
          <Field label="What to do">
            <Textarea
              value={job.description}
              rows={3}
              maxLength={20_000}
              onChange={(event) => onChange(updateJob(plan, index, { description: event.target.value }))}
            />
          </Field>
          <Field label="Kind of change">
            <Select
              value={job.changeType}
              onChange={(event) =>
                onChange(
                  updateJob(plan, index, {
                    changeType: event.target.value as PlannedJob["changeType"],
                  }),
                )
              }
            >
              {changeTypes.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Done when" hint="One check per line." className="md:col-span-2">
            <Textarea
              value={job.acceptanceCriteria.join("\n")}
              rows={Math.max(2, job.acceptanceCriteria.length)}
              onChange={(event) =>
                onChange(
                  updateJob(plan, index, {
                    acceptanceCriteria: event.target.value
                      .split("\n")
                      .map((line) => line.trimStart())
                      .filter(Boolean)
                      .slice(0, 10),
                  }),
                )
              }
            />
          </Field>
        </div>
      )}
      {others.length > 0 && (!readOnly || job.dependsOn.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">Waits for</span>
          {(readOnly ? others.filter(({ at }) => job.dependsOn.includes(at)) : others).map(({ title, at }) => {
            const on = job.dependsOn.includes(at);

            return (
              <button
                key={at}
                type="button"
                disabled={readOnly}
                aria-pressed={on}
                aria-label={`Job ${at + 1}: ${title || "Untitled"}`}
                title={title || "Untitled"}
                onClick={() => onChange(toggleDependency(plan, index, at))}
                className={cn(
                  "min-w-8 cursor-pointer rounded-full border px-2 py-0.5 text-xs disabled:cursor-default",
                  on
                    ? "border-primary bg-primary/15 text-foreground"
                    : "border-border bg-transparent text-muted-foreground",
                )}
              >
                {at + 1}
              </button>
            );
          })}
          {readOnly && job.dependsOn.length === 0 && <span className="text-muted-foreground">nothing</span>}
        </div>
      )}
    </div>
  );
}
