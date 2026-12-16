"use client";

import { Compass } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
import { type DeliveryMode, effectiveDeliveryMode } from "../../delivery/policy";
import type { Repository } from "../../repositories/model";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Field, Input, Select } from "../ui/field";
import { Switch } from "../ui/switch";
import { ModelFields } from "../work/model-fields";
import { getSettings, providers } from "../worker-settings/api";
import { enabledOf, ProviderOptions, useEnabledProviders } from "../worker-settings/enabled-providers";
import { getLead, type LeadOverview, type LeadSettings, setLead, setRepositoryLead } from "./api";

/** Why the lead agent cannot work in this repository, or null when it can. `mode` is null until it is known. */
export function whyNoLead(
  repository: Pick<Repository, "provider" | "deliveryMode">,
  mode: DeliveryMode | null,
): string | null {
  if (repository.provider !== "github") {
    return "Only for GitHub repositories, because finished work has to merge by itself.";
  }

  const known = repository.deliveryMode ?? mode;

  return known && effectiveDeliveryMode(known, null, repository.provider) !== "auto_merge"
    ? 'Finished work has to merge by itself here. Change "When a job finishes" to merge when checks pass first.'
    : null;
}

export function RepositoryLeadSwitch({
  repository,
  mode,
  disabled = false,
  onChange,
}: {
  repository: Repository;
  mode: DeliveryMode | null;
  disabled?: boolean;
  onChange: (enabled: boolean) => void;
}) {
  const id = useId();
  const problem = whyNoLead(repository, mode);

  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex flex-col">
        <span id={`${id}-lead`} className="text-sm font-medium">
          Lead agent
        </span>
        <span className="text-xs text-muted-foreground">
          Reviews and merges finished work, approves plans, answers agents and rescues failed jobs. It asks you before
          releases, spending, new accounts or secrets, deleting data, and changes to what the product is.
        </span>
        {problem && <span className="text-xs text-warning">{problem}</span>}
      </div>
      <Switch
        aria-labelledby={`${id}-lead`}
        checked={repository.lead}
        // One that is on can always be switched off.
        disabled={disabled || (problem !== null && !repository.lead)}
        onCheckedChange={onChange}
      />
    </div>
  );
}

/** The switch on a repository's card and, while it is on, the agent the lead uses there. */
export function RepositoryLead({
  repository,
  disabled,
  save,
}: {
  repository: Repository;
  disabled: boolean;
  save: (action: () => Promise<void>, done: string) => Promise<void>;
}) {
  const [mode, setMode] = useState<DeliveryMode | null>(null);

  useEffect(() => {
    let current = true;
    getSettings().then(
      (settings) => current && setMode(settings.deliveryMode),
      () => {},
    );

    return () => {
      current = false;
    };
  }, []);

  return (
    <>
      <RepositoryLeadSwitch
        repository={repository}
        mode={mode}
        disabled={disabled}
        onChange={(enabled) =>
          void save(
            () => setRepositoryLead(repository, { enabled }),
            enabled ? "The lead agent starts with what already waits here." : "The lead agent is off here.",
          )
        }
      />
      {repository.lead && <LeadAgentForm repository={repository} disabled={disabled} save={save} />}
    </>
  );
}

function LeadAgentForm({ repository, disabled, save }: Parameters<typeof RepositoryLead>[0]) {
  const chosen = repository.leadAgent;
  const enabled = useEnabledProviders();
  const [provider, setProvider] = useState<string>(chosen?.provider ?? "");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    // The model fields appear once the list has loaded; without them the choice is left as it was.
    const kept = !data.has("model") && provider === chosen?.provider;
    const model = kept ? chosen.model : String(data.get("model") ?? "");
    const effort = kept ? chosen.effort : String(data.get("effort") ?? "");
    const agent = provider ? { provider, ...(model ? { model } : {}), ...(effort ? { effort } : {}) } : null;

    void save(() => setRepositoryLead(repository, { enabled: true, agent }), "Saved.");
  }

  return (
    <form className="flex flex-col gap-3 rounded-md border border-border p-3" onSubmit={submit}>
      <Field label="Which agent leads" hint="Small changes to docs, tests and CI are always reviewed at low effort.">
        <Select value={provider} disabled={disabled} onChange={(event) => setProvider(event.target.value)}>
          <option value="">The first agent switched on in Settings</option>
          <ProviderOptions options={enabledOf(enabled, providers, chosen?.provider)} />
        </Select>
      </Field>
      {provider && (
        <ModelFields
          key={provider}
          provider={provider}
          disabled={disabled}
          initial={provider === chosen?.provider ? chosen : undefined}
        />
      )}
      <div>
        <Button type="submit" size="sm" variant="outline" disabled={disabled}>
          Save agent
        </Button>
      </div>
    </form>
  );
}

/** For the whole factory: pause the lead agent, and how many runs it may use in a day. */
export function LeadCard() {
  const id = useId();
  const [lead, setLeadState] = useState<LeadOverview | null>(null);
  const [runs, setRuns] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const count = Number(runs);

  useEffect(() => {
    getLead().then(
      (next) => {
        setLeadState(next);
        setRuns(String(next.settings.runsPerDay));
      },
      (reason) => setMessage({ text: reason instanceof Error ? reason.message : "Could not load.", error: true }),
    );
  }, []);

  async function save(settings: Partial<LeadSettings>, done: string) {
    setPending(true);
    setMessage(null);

    try {
      setLeadState(await setLead(settings));
      setMessage({ text: done, error: false });
    } catch (reason) {
      setMessage({ text: reason instanceof Error ? reason.message : "Could not save.", error: true });
    } finally {
      setPending(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Compass className="size-4" aria-hidden />
          Lead agent
        </CardTitle>
        <p className="m-0 text-xs text-muted-foreground">
          Decides in your place in the repositories where it is switched on, on the Repositories page.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex flex-col">
            <span id={`${id}-paused`} className="text-sm font-medium">
              Pause the lead agent
            </span>
            <span className="text-xs text-muted-foreground">
              Stops what it is doing and cancels merges it started. Work then waits for you.
            </span>
          </div>
          <Switch
            aria-labelledby={`${id}-paused`}
            checked={lead?.settings.paused ?? false}
            disabled={pending || !lead}
            onCheckedChange={(paused) => void save({ paused }, paused ? "Paused." : "It carries on.")}
          />
        </div>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void save({ runsPerDay: count }, "Saved.");
          }}
        >
          <Field
            label="Runs per day"
            hint={
              lead
                ? `One run is one decision. ${lead.runsLeftToday} left today; the count starts again at midnight UTC.`
                : "One run is one decision."
            }
          >
            <Input
              type="number"
              min={1}
              max={1000}
              required
              value={runs}
              disabled={pending || !lead}
              onChange={(event) => setRuns(event.target.value)}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={
                pending ||
                !lead ||
                !Number.isInteger(count) ||
                count < 1 ||
                count > 1_000 ||
                count === lead.settings.runsPerDay
              }
            >
              Save
            </Button>
            {message && (
              <span
                role={message.error ? "alert" : "status"}
                className={message.error ? "text-xs text-danger" : "text-xs text-muted-foreground"}
              >
                {message.text}
              </span>
            )}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
