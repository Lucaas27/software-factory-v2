"use client";

import { useEffect, useState } from "react";
import { defaultModelLabel, type AgentModel, type ModelDefault } from "../../agents/model-names";
import { getModelDefaults } from "../dashboard/api";
import { Field, Select } from "../ui/field";

/**
 * Model and effort for a Claude job, from what Claude itself last reported. Leaving a field on Default sends
 * nothing, so the default from Settings applies, or else Claude's own. Nothing is shown for other agents, or before the worker has a list.
 */
export function ModelFields({ provider, disabled, initial }: {
  provider: string;
  disabled?: boolean;
  // The choice already made, when changing one.
  initial?: { model?: string; effort?: string };
}) {
  const [models, setModels] = useState<AgentModel[]>([]);
  const [saved, setSaved] = useState<ModelDefault | null>(null);
  const [model, setModel] = useState(initial?.model ?? "");

  useEffect(() => {
    let current = true;
    getModelDefaults().then((state) => {
      if (current) {
        setModels(state.models);
        setSaved(state.defaults.claude ?? null);
      }
    }, () => {});

    return () => {
      current = false;
    };
  }, []);

  if (provider !== "claude" || models.length === 0) {
    return null;
  }

  // The model a job on Default will really run on.
  const standard = models.find((item) => item.value === (saved?.model ?? "default"));
  const chosen = models.find((item) => item.value === model) ?? standard;
  const efforts = chosen?.efforts ?? [];

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Model" hint={chosen?.description}>
        <Select name="model" value={model} disabled={disabled} onChange={(event) => setModel(event.target.value)}>
          <option value="">{defaultModelLabel(models, saved?.model)}</option>
          {models.filter((item) => item.value !== "default").map((item) => (
            <option key={item.value} value={item.value}>{item.label}</option>
          ))}
          {model && !models.some((item) => item.value === model) && <option value={model}>{model}</option>}
        </Select>
      </Field>
      <Field label="Effort">
        {/* A new key per model, so a level the next model lacks is not kept. */}
        <Select
          key={model}
          name="effort"
          defaultValue={model === (initial?.model ?? "") ? initial?.effort ?? "" : ""}
          disabled={disabled || efforts.length === 0}
        >
          {/* The saved effort goes only with the saved model. */}
          <option value="">{!model && saved?.effort ? `Default (${saved.effort})` : "Default"}</option>
          {efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
        </Select>
      </Field>
    </div>
  );
}
