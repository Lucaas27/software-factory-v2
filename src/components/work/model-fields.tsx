"use client";

import { useEffect, useState } from "react";
import type { AgentModel } from "../../agents/model-names";
import { listModels } from "../dashboard/api";
import { Field, Select } from "../ui/field";

/**
 * Model and effort for a Claude job, from what Claude itself last reported. Leaving a field on Default sends
 * nothing. Nothing is shown for other agents, or before the worker has a list.
 */
export function ModelFields({ provider, disabled }: { provider: string; disabled?: boolean }) {
  const [models, setModels] = useState<AgentModel[]>([]);
  const [model, setModel] = useState("");

  useEffect(() => {
    let current = true;
    listModels().then((list) => current && setModels(list), () => {});

    return () => {
      current = false;
    };
  }, []);

  if (provider !== "claude" || models.length === 0) {
    return null;
  }

  const standard = models.find((item) => item.value === "default");
  const efforts = (models.find((item) => item.value === model) ?? standard)?.efforts ?? [];

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Model" hint={(models.find((item) => item.value === model) ?? standard)?.description}>
        <Select name="model" value={model} disabled={disabled} onChange={(event) => setModel(event.target.value)}>
          <option value="">Default</option>
          {models.filter((item) => item.value !== "default").map((item) => (
            <option key={item.value} value={item.value}>{item.label}</option>
          ))}
        </Select>
      </Field>
      <Field label="Effort">
        {/* A new key per model, so a level the next model lacks is not kept. */}
        <Select key={model} name="effort" defaultValue="" disabled={disabled || efforts.length === 0}>
          <option value="">Default</option>
          {efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
        </Select>
      </Field>
    </div>
  );
}
