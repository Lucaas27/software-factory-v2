"use client";

import { Search } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { type Job, maxDependencies } from "../../jobs/model";
import type { Repository } from "../../repositories/model";
import { jobEnvironmentInput } from "../../secrets/env";
import { createJob, type NewJob } from "../dashboard/api";
import { EnvironmentFields, type EnvironmentRow, environmentEntries } from "../dashboard/environment-fields";
import { useProtectionAllowed } from "../dashboard/protection-fields";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Field, Input, Select, Textarea } from "../ui/field";
import { ProviderOptions, useProviderChoice } from "../worker-settings/enabled-providers";
import { JobNumber } from "./job-number";
import { ModelFields } from "./model-fields";

type JobAttempt = { key: string; input: NewJob };

export const changeTypes = [
  ["feat", "New feature"],
  ["fix", "Bug fix"],
  ["perf", "Performance"],
  ["refactor", "Refactor"],
  ["docs", "Documentation"],
  ["test", "Tests"],
  ["build", "Build"],
  ["ci", "CI"],
  ["chore", "Maintenance"],
  ["style", "Formatting"],
  ["revert", "Revert"],
] as const;

// The form has two submit buttons; only "Save on hold" carries this name and value.
export function isHoldRequest(submitter: unknown): boolean {
  return (
    typeof submitter === "object" &&
    submitter !== null &&
    (submitter as { name?: unknown }).name === "intent" &&
    (submitter as { value?: unknown }).value === "hold"
  );
}

export function NewJobDialog({
  open,
  onOpenChange,
  repositories,
  defaultRepositoryId,
  repositoriesLoaded,
  jobs,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repositories: Repository[];
  // The repository picked in the sidebar, if any.
  defaultRepositoryId: string | null;
  repositoriesLoaded: boolean;
  // Loaded jobs a new job may wait for.
  jobs: Job[];
  onCreated: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [attempt, setAttempt] = useState<JobAttempt | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [rows, setRows] = useState<EnvironmentRow[]>([]);
  const allowed = useProtectionAllowed();
  const [dependsOn, setDependsOn] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [provider, setProvider, providerOptions] = useProviderChoice("claude");
  const busy = useRef(false);
  const waitable = jobs.filter((job) => job.state !== "done");
  const shown = waitable
    .filter((job) => `#${job.number} ${job.title}`.toLowerCase().includes(filter.trim().toLowerCase()))
    .slice(0, 50);
  const locked = pending || attempt !== null;

  function reset() {
    setAttempt(null);
    setRows([]);
    setDependsOn([]);
    setFilter("");
    setAdvanced(false);
    setProvider("claude");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (busy.current) {
      return;
    }

    const form = event.currentTarget;
    const data = new FormData(form);
    const environment = jobEnvironmentInput.safeParse(environmentEntries(rows, allowed === true));

    if (!attempt && !environment.success) {
      setMessage(environment.error.issues[0]?.message ?? "Check the environment variables.");
      setAdvanced(true);
      return;
    }

    const currentAttempt: JobAttempt = attempt ?? {
      key: crypto.randomUUID(),
      input: {
        repositoryId: String(data.get("repositoryId")),
        title: String(data.get("title")),
        description: String(data.get("description")),
        provider: String(data.get("provider")) as NewJob["provider"],
        workerId: null,
        changeType: String(data.get("changeType")) as NewJob["changeType"],
        ...(data.get("model") ? { model: String(data.get("model")) } : {}),
        ...(data.get("effort") ? { effort: String(data.get("effort")) } : {}),
        ...(String(data.get("slackSummary") ?? "").trim()
          ? { slackSummary: String(data.get("slackSummary")).trim() }
          : {}),
        ...(isHoldRequest((event.nativeEvent as SubmitEvent).submitter) ? { held: true } : {}),
        ...(dependsOn.length ? { dependsOn } : {}),
        ...(environment.success && environment.data.length ? { environment: environment.data } : {}),
      },
    };
    busy.current = true;
    setPending(true);
    setMessage(null);
    setAttempt(currentAttempt);

    try {
      await createJob(currentAttempt.input, currentAttempt.key);
      form.reset();
      reset();
      onCreated();
      onOpenChange(false);
    } catch (error) {
      setMessage(
        `${error instanceof Error ? error.message : "The request failed."} ` +
          "It may or may not have been created. Retry the same request, or discard it before starting another.",
      );
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function toggle(id: string) {
    setDependsOn((current) =>
      current.includes(id)
        ? current.filter((item) => item !== id)
        : current.length < maxDependencies
          ? [...current, id]
          : current,
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>New job</DialogTitle>
          <DialogDescription>
            Create job queues it for a worker. Save on hold keeps it in Plan until you release it.
          </DialogDescription>
        </DialogHeader>
        <form id="new-job-form" className="flex flex-col gap-4" onSubmit={submit}>
          <fieldset disabled={locked} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
            <Field label="Repository">
              <Select name="repositoryId" required defaultValue={defaultRepositoryId ?? ""}>
                <option value="" disabled>
                  Select a repository
                </option>
                {repositories.map((repository) => (
                  <option key={repository.id} value={repository.id}>
                    {repository.owner}/{repository.name} ({repository.provider})
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Title">
              <Input name="title" required maxLength={300} placeholder="Add a dark mode toggle to settings" />
            </Field>
            <Field label="What should the agent do?" hint="Describe the outcome and how to check it. Markdown is fine.">
              <Textarea name="description" rows={6} maxLength={100000} />
            </Field>
            <Field
              label="Slack summary (optional, visible in Slack)"
              hint="One short line for Slack alerts. Leave it empty to send no summary. Do not put anything private in it."
            >
              <Input name="slackSummary" maxLength={120} placeholder="Dark mode for settings" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Type of change">
                <Select name="changeType" defaultValue="feat">
                  {changeTypes.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label} ({value})
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Agent">
                <Select name="provider" value={provider} onChange={(event) => setProvider(event.target.value)}>
                  <ProviderOptions options={providerOptions} />
                </Select>
              </Field>
            </div>
            <ModelFields provider={provider} />
            <button
              type="button"
              className="cursor-pointer self-start border-0 bg-transparent p-0 text-sm text-primary hover:underline"
              aria-expanded={advanced}
              onClick={() => setAdvanced((value) => !value)}
            >
              {advanced ? "Hide" : "Show"} dependencies and environment variables
              {(dependsOn.length > 0 || rows.length > 0) && ` (${dependsOn.length + rows.length} set)`}
            </button>
            {advanced && (
              <>
                <div className="flex flex-col gap-2">
                  <span className="text-sm font-medium">Waits for (optional)</span>
                  <span className="text-xs text-muted-foreground">
                    It starts only after every job you tick is done. Up to {maxDependencies}.
                  </span>
                  {waitable.length === 0 ? (
                    <p className="m-0 text-xs text-muted-foreground">No loaded job is still open.</p>
                  ) : (
                    <>
                      <div className="relative">
                        <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden />
                        <Input
                          value={filter}
                          onChange={(event) => setFilter(event.target.value)}
                          placeholder="Filter jobs"
                          aria-label="Filter jobs"
                          className="pl-8"
                        />
                      </div>
                      <ul className="m-0 max-h-40 list-none overflow-y-auto rounded-md border border-border p-1">
                        {shown.map((job) => (
                          <li key={job.id}>
                            <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-muted">
                              <input
                                type="checkbox"
                                checked={dependsOn.includes(job.id)}
                                onChange={() => toggle(job.id)}
                                className="accent-primary"
                              />
                              <span className="truncate">
                                <JobNumber number={job.number} />
                                {job.title}
                              </span>
                              <span className="ml-auto text-xs text-muted-foreground">{job.state}</span>
                            </label>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
                <EnvironmentFields rows={rows} onChange={setRows} protectable={allowed === true} />
              </>
            )}
          </fieldset>
          {repositoriesLoaded && repositories.length === 0 && (
            <p className="m-0 text-sm text-warning">Add a repository first, on the Repositories page.</p>
          )}
          {message && (
            <p role="status" className="m-0 text-sm text-danger">
              {message}
            </p>
          )}
        </form>
        <DialogFooter>
          {attempt && !pending && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                reset();
                setMessage("Discarded here. It may still have been created, so refresh the board before trying again.");
              }}
            >
              Discard request
            </Button>
          )}
          <Button type="button" variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          {!attempt && (
            <Button
              type="submit"
              form="new-job-form"
              name="intent"
              value="hold"
              variant="outline"
              disabled={pending || repositories.length === 0}
            >
              Save on hold
            </Button>
          )}
          <Button
            type="submit"
            form="new-job-form"
            name="intent"
            value="create"
            disabled={pending || (!attempt && repositories.length === 0)}
          >
            {pending ? "Creating…" : attempt ? "Retry same request" : "Create job"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
