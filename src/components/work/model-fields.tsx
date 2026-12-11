"use client";

import { useEffect, useState } from "react";
import {
  type AgentModel,
  defaultEffortLabel,
  defaultModelLabel,
  fallbackEfforts,
  type ModelDefault,
} from "../../agents/model-names";
import { getModelDefaults } from "../dashboard/api";
import { Field, Select } from "../ui/field";

type Choice = {
  provider: string;
  disabled?: boolean;
  // Put in front of the field names, when a form has two choices.
  prefix?: string;
  // The choice already made, when changing one.
  initial?: { model?: string; effort?: string };
};

/**
 * Model and effort for a job, from what its agent last reported. Leaving a field on Default sends nothing, so the
 * default from Settings applies, or else the agent's own.
 */
export function ModelFields(props: Choice) {
  const [state, setState] = useState<Awaited<ReturnType<typeof getModelDefaults>> | null>(null);

  useEffect(() => {
    let current = true;
    getModelDefaults().then(
      (value) => {
        if (current) {
          setState(value);
        }
      },
      () => {},
    );

    return () => {
      current = false;
    };
  }, []);

  const provider = props.provider as keyof NonNullable<typeof state>["models"];

  // A new key per agent, so one agent's model is never sent to another.
  return (
    state && (
      <ModelChoice
        key={provider}
        {...props}
        models={state.models[provider] ?? []}
        saved={state.defaults[provider] ?? null}
      />
    )
  );
}

/** Nothing is shown for Claude before the worker has its list. The others at least offer an effort. */
export function ModelChoice({
  provider,
  disabled,
  initial,
  models,
  saved,
  prefix = "",
}: Choice & {
  models: AgentModel[];
  saved: ModelDefault | null;
}) {
  const [model, setModel] = useState(initial?.model ?? "");

  if (provider === "claude" && models.length === 0) {
    return null;
  }

  // The model a job on Default will really run on.
  const standard = models.find((item) => item.value === (saved?.model ?? "default"));
  const chosen = models.find((item) => item.value === model) ?? standard;
  const efforts = models.length ? (chosen?.efforts ?? []) : fallbackEfforts(provider);

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field
        label="Model"
        hint={models.length === 0 ? "No model list from this agent yet." : chosen?.description || undefined}
      >
        <Select
          name={`${prefix}model`}
          value={model}
          disabled={disabled}
          onChange={(event) => setModel(event.target.value)}
        >
          <option value="">{defaultModelLabel(models, saved?.model)}</option>
          {models
            .filter((item) => item.value !== "default")
            .map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          {model && !models.some((item) => item.value === model) && <option value={model}>{model}</option>}
        </Select>
      </Field>
      <Field label="Effort">
        {/* A new key per model, so a level the next model lacks is not kept. */}
        <Select
          key={model}
          name={`${prefix}effort`}
          defaultValue={model === (initial?.model ?? "") ? (initial?.effort ?? "") : ""}
          disabled={disabled || efforts.length === 0}
        >
          {/* The saved effort goes only with the saved model. */}
          <option value="">{defaultEffortLabel(models, model || undefined, saved)}</option>
          {efforts.map((effort) => (
            <option key={effort} value={effort}>
              {effort}
            </option>
          ))}
        </Select>
      </Field>
    </div>
  );
}
