"use client";

import { Cpu } from "lucide-react";
import { useEffect, useState } from "react";
import {
  type AgentModel,
  defaultEffortLabel,
  defaultModelLabel,
  fallbackEfforts,
  type ModelDefault,
} from "../../agents/model-names";
import { getModelDefaults, saveModelDefault } from "../dashboard/api";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Field, Select } from "../ui/field";
import { providers } from "../worker-settings/api";
import { enabledOf, useEnabledProviders } from "../worker-settings/enabled-providers";

type Provider = "claude" | "codex" | "copilot";

const names: Record<Provider, string> = { claude: "Claude", codex: "Codex", copilot: "Copilot" };

export function ProviderDefault({
  provider,
  saved,
  models,
}: {
  provider: Provider;
  saved: ModelDefault;
  models: AgentModel[];
}) {
  const [value, setValue] = useState(saved);
  const [stored, setStored] = useState(saved);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const chosen = models.find((item) => item.value === (value.model ?? "default"));
  const efforts = models.length ? (chosen?.efforts ?? []) : fallbackEfforts(provider);
  const changed = value.model !== stored.model || value.effort !== stored.effort;

  async function save() {
    setPending(true);
    setMessage(null);

    try {
      await saveModelDefault(provider, value);
      setStored(value);
      setMessage({ text: "Saved.", error: false });
    } catch (reason) {
      setMessage({ text: reason instanceof Error ? reason.message : "Could not save.", error: true });
    } finally {
      setPending(false);
    }
  }

  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 border-t border-border p-0 pt-3">
      <legend className="float-left mb-3 w-full p-0 text-sm font-medium">{names[provider]}</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Model" hint={models.length === 0 ? "No model list from this agent yet." : undefined}>
          <Select
            value={value.model ?? ""}
            disabled={pending}
            // A level the next model lacks is not carried over.
            onChange={(event) => setValue({ model: event.target.value || null, effort: null })}
          >
            <option value="">{defaultModelLabel(models)}</option>
            {models
              .filter((item) => item.value !== "default")
              .map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            {value.model && !models.some((item) => item.value === value.model) && (
              <option value={value.model}>{value.model} (no longer listed)</option>
            )}
          </Select>
        </Field>
        <Field label="Effort">
          <Select
            value={value.effort ?? ""}
            disabled={pending || efforts.length === 0}
            onChange={(event) => setValue({ ...value, effort: event.target.value || null })}
          >
            <option value="">{defaultEffortLabel(models, value.model ?? undefined, null)}</option>
            {efforts.map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <div className="flex items-center gap-3">
        <Button size="sm" disabled={pending || !changed} onClick={() => void save()}>
          Save {names[provider]}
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
    </fieldset>
  );
}

export function ModelsCard() {
  const [state, setState] = useState<{
    models: Partial<Record<Provider, AgentModel[]>>;
    defaults: Record<string, ModelDefault>;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const enabled = useEnabledProviders();

  useEffect(() => {
    getModelDefaults().then(setState, (reason) =>
      setError(reason instanceof Error ? reason.message : "Could not load."),
    );
  }, []);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Cpu className="size-4" aria-hidden />
          Default models
        </CardTitle>
        <p className="m-0 text-xs text-muted-foreground">Used by any job or goal that does not choose its own.</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error && (
          <p role="alert" className="m-0 text-sm text-danger">
            {error}
          </p>
        )}
        {!state && !error && (
          <p role="status" className="m-0 text-sm text-muted-foreground">
            Loading…
          </p>
        )}
        {state &&
          enabledOf(enabled, providers).map((provider) => (
            <ProviderDefault
              key={provider}
              provider={provider}
              saved={state.defaults[provider] ?? { model: null, effort: null }}
              models={state.models[provider] ?? []}
            />
          ))}
      </CardContent>
    </Card>
  );
}
