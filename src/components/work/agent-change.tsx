"use client";

import { type FormEvent, useState } from "react";
import { setAgent, setGoalPlanner } from "../dashboard/api";
import { Button } from "../ui/button";
import { Field, Select } from "../ui/field";
import { providers } from "../worker-settings/api";
import { enabledOf, ProviderOptions, useEnabledProviders } from "../worker-settings/enabled-providers";
import { ModelFields } from "./model-fields";

type Current = { id: string; provider: string; model?: string; effort?: string };

/**
 * "Change agent or model" for a job or goal that has not run, or will run again. For a goal's planner, `planner` is
 * its own choice (if any) and the form can also put it back to following the goal's agent.
 */
export function AgentChange({
  kind,
  current,
  onChanged,
  planner,
}: {
  kind: "jobs" | "goals" | "planner";
  current: Current;
  onChanged: () => void | Promise<void>;
  planner?: { provider: string; model?: string; effort?: string } | null;
}) {
  const isPlanner = kind === "planner";
  const [open, setOpen] = useState(false);
  const enabled = useEnabledProviders();
  const [provider, setProvider] = useState<string>(current.provider);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    // The model fields appear once Claude's list has loaded; without them the choice is left as it was.
    const kept = !data.has("model") && provider === current.provider;
    const model = kept ? current.model : String(data.get("model") ?? "");
    const effort = kept ? current.effort : String(data.get("effort") ?? "");

    setPending(true);
    setMessage(null);

    try {
      const choice = { provider, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
      await (isPlanner ? setGoalPlanner(current.id, choice) : setAgent(kind, current.id, choice));
      await onChanged();
      setOpen(false);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : "Could not change the agent.");
    } finally {
      setPending(false);
    }
  }

  if (!open) {
    return (
      <div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setProvider(current.provider);
            setOpen(true);
          }}
        >
          {isPlanner ? "Change the planner" : "Change agent or model"}
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={(event) => void save(event)} className="flex flex-col gap-3 rounded-md border border-border p-3">
      <Field label="Agent">
        <Select value={provider} disabled={pending} onChange={(event) => setProvider(event.target.value)}>
          <ProviderOptions options={enabledOf(enabled, providers, current.provider)} />
        </Select>
      </Field>
      <ModelFields
        key={provider}
        provider={provider}
        disabled={pending}
        initial={provider === current.provider ? current : undefined}
      />
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={pending}>
          {pending ? "Saving…" : "Save"}
        </Button>
        {isPlanner && planner && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => {
              setPending(true);
              setMessage(null);
              setGoalPlanner(current.id, null)
                .then(onChanged)
                .then(() => setOpen(false))
                .catch((reason: unknown) => {
                  setMessage(reason instanceof Error ? reason.message : "Could not change the planner.");
                })
                .finally(() => setPending(false));
            }}
          >
            Same as the jobs
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
      {message && (
        <p role="alert" className="m-0 text-sm text-danger">
          {message}
        </p>
      )}
    </form>
  );
}
