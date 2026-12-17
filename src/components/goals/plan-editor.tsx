"use client";

import { ArrowDown, ArrowUp, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { moveJob, removeJob, toggleDependency, updateJob } from "../../goals/edit";
import { cn } from "../../lib/cn";
import type { GoalPlan, PlannedJob } from "../dashboard/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Field, Input, Select, Textarea } from "../ui/field";
import { Markdown } from "../ui/markdown";
import { changeTypes } from "../work/new-job-dialog";

/** The planner's jobs in order, read first and editable before approval. */
export function PlanEditor({
  plan,
  onChange,
  readOnly,
}: {
  plan: GoalPlan;
  onChange: (plan: GoalPlan) => void;
  readOnly: boolean;
}) {
  const [editing, setEditing] = useState<number | null>(null);

  return (
    <ol className="m-0 flex list-none flex-col gap-3 p-0">
      {plan.jobs.map((job, index) => (
        <li key={index} className="rounded-lg border border-border bg-card p-4">
          <PlannedJobCard
            job={job}
            index={index}
            plan={plan}
            readOnly={readOnly}
            editing={editing === index}
            onEdit={(open) => setEditing(open ? index : null)}
            // The form follows its job to the new place.
            onMove={(to) => {
              setEditing(to);
              onChange(moveJob(plan, index, to));
            }}
            onChange={(next) => {
              if (next.jobs.length < plan.jobs.length) {
                setEditing(null);
              }

              onChange(next);
            }}
          />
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
      {plan.brief !== undefined &&
        (readOnly ? (
          <div className="rounded-lg border border-border bg-card p-4">
            <Markdown className="text-sm">{plan.brief}</Markdown>
          </div>
        ) : (
          <Textarea
            aria-label="Product brief"
            value={plan.brief}
            rows={16}
            maxLength={6_000}
            onChange={(event) => onChange({ ...plan, brief: event.target.value || undefined })}
          />
        ))}
      <p className="m-0 text-sm text-muted-foreground">
        {plan.brief !== undefined
          ? "These are the goals that build it, in order. Each is planned in detail after the one before it is finished."
          : "This goal is split into phases. Each becomes a goal of its own, planned in detail after the one before it is finished."}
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

export function PlannedJobCard({
  job,
  index,
  plan,
  readOnly,
  editing,
  onEdit,
  onMove,
  onChange,
}: {
  job: PlannedJob;
  index: number;
  plan: GoalPlan;
  readOnly: boolean;
  editing: boolean;
  onEdit: (open: boolean) => void;
  onMove: (to: number) => void;
  onChange: (plan: GoalPlan) => void;
}) {
  const open = editing && !readOnly;
  const others = plan.jobs
    .map((other, at) => ({ title: other.title || "Untitled", at }))
    .filter(({ at }) => at !== index);
  const waits = others.filter(({ at }) => job.dependsOn.includes(at));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start gap-2">
        <span
          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-xs"
          aria-hidden
        >
          {index + 1}
        </span>
        {open ? (
          <Input
            aria-label={`Job ${index + 1} title`}
            value={job.title}
            maxLength={300}
            onChange={(event) => onChange(updateJob(plan, index, { title: event.target.value }))}
            className="flex-1 font-medium"
          />
        ) : (
          <h3 className="m-0 flex-1 text-base font-medium">{job.title}</h3>
        )}
        {!readOnly && !open && (
          <Button variant="ghost" size="sm" aria-label={`Edit job ${index + 1}`} onClick={() => onEdit(true)}>
            <Pencil />
            Edit
          </Button>
        )}
      </div>
      {(!open || job.issues.length > 0) && (
        <p className="m-0 flex flex-wrap gap-1.5 text-xs text-muted-foreground">
          {/* The form has its own field for the kind. */}
          {!open && <Badge tone="info">{changeTypes.find(([value]) => value === job.changeType)?.[1]}</Badge>}
          {job.issues.map((number) => (
            <span key={number} className="rounded-full bg-muted px-2 py-0.5 font-mono">
              Issue #{number}
            </span>
          ))}
        </p>
      )}
      {open ? (
        <div className="grid gap-3 md:grid-cols-[1fr_12rem]">
          <Field label="What you get" className="md:col-span-2">
            <Textarea
              value={job.outcome}
              rows={2}
              maxLength={500}
              className="field-sizing-content"
              onChange={(event) => onChange(updateJob(plan, index, { outcome: event.target.value }))}
            />
          </Field>
          <Field label="Technical details" hint="What the agent reads.">
            <Textarea
              value={job.description}
              rows={3}
              maxLength={20_000}
              className="field-sizing-content"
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
              // Uncontrolled: empty lines are left out of the plan, but must stay in the box while typing.
              defaultValue={job.acceptanceCriteria.join("\n")}
              rows={Math.max(2, job.acceptanceCriteria.length)}
              className="field-sizing-content"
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
      ) : (
        <>
          {job.outcome && <p className="m-0 text-sm">{job.outcome}</p>}
          {job.acceptanceCriteria.length > 0 && (
            <div className="text-sm">
              <p className="m-0 text-xs font-medium text-muted-foreground">Done when</p>
              <ul className="m-0 pl-5">
                {job.acceptanceCriteria.map((item, at) => (
                  <li key={at}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {waits.length > 0 && (
            <p className="m-0 text-xs text-muted-foreground">
              Starts after: {waits.map(({ at, title }) => `${at + 1} · ${title}`).join(", ")}
            </p>
          )}
          {job.description && (
            // Without a plain line the detail is all there is to say what the job does, so it starts open.
            <details open={!job.outcome} className="text-sm">
              <summary className="cursor-pointer text-xs text-muted-foreground">Technical details</summary>
              <Markdown className="mt-2 text-muted-foreground">{job.description}</Markdown>
            </details>
          )}
        </>
      )}
      {open && others.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">Starts after</span>
          {others.map(({ title, at }) => {
            const on = job.dependsOn.includes(at);

            return (
              <button
                key={at}
                type="button"
                aria-pressed={on}
                onClick={() => onChange(toggleDependency(plan, index, at))}
                className={cn(
                  "max-w-full cursor-pointer truncate rounded-full border px-2 py-0.5 text-xs",
                  on
                    ? "border-primary bg-primary/15 text-foreground"
                    : "border-border bg-transparent text-muted-foreground",
                )}
              >
                {at + 1} · {title}
              </button>
            );
          })}
        </div>
      )}
      {open && (
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="size-9"
            aria-label={`Move job ${index + 1} up`}
            disabled={index === 0}
            onClick={() => onMove(index - 1)}
          >
            <ArrowUp />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-9"
            aria-label={`Move job ${index + 1} down`}
            disabled={index === plan.jobs.length - 1}
            onClick={() => onMove(index + 1)}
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
          <Button size="sm" variant="outline" className="ml-auto" onClick={() => onEdit(false)}>
            Done
          </Button>
        </div>
      )}
    </div>
  );
}
