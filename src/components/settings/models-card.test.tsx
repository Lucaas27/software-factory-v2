import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { defaultEffortLabel, defaultModelLabel } from "../../agents/model-names";
import { ModelChoice } from "../work/model-fields";
import { enabledOf } from "../worker-settings/enabled-providers";
import { ProviderDefault } from "./models-card";

const none = { model: null, effort: null };

it("offers the model as a dropdown for every agent, never a typed box", () => {
  for (const provider of ["claude", "codex", "copilot"] as const) {
    const html = renderToStaticMarkup(<ProviderDefault provider={provider} saved={none} models={[]} />);

    expect(html).not.toContain("<input");
    expect(html).toContain('<option value="" selected="">Default</option>');
    expect(html).toContain("No model list from this agent yet");
  }
});

it("lists what the agent reported and keeps a saved model that is no longer listed", () => {
  const models = [{ value: "opus", label: "Opus", description: "", efforts: ["low"] }];
  const html = renderToStaticMarkup(
    <ProviderDefault provider="claude" saved={{ model: "older", effort: null }} models={models} />,
  );

  expect(html).toContain('<option value="opus">Opus</option>');
  expect(html).toContain("older (no longer listed)");
  expect(html).not.toContain("No model list");
});

it("names the model that Default stands for", () => {
  const models = [
    { value: "default", label: "Default (recommended)", description: "Sonnet 5.5 · Routine", efforts: [] },
  ];
  const html = renderToStaticMarkup(<ProviderDefault provider="claude" saved={none} models={models} />);

  expect(html).toContain("Default (Sonnet 5.5)");
});

it("names the saved default on a job form, and says just Default when the name is unknown", () => {
  const models = [
    { value: "default", label: "Default (recommended)", description: "Sonnet 5.5 · Routine", efforts: [] },
    { value: "opus", label: "Opus", description: "Opus 5.5 · Complex", efforts: [] },
  ];

  expect(defaultModelLabel(models)).toBe("Default (Sonnet 5.5)");
  expect(defaultModelLabel(models, "opus")).toBe("Default (Opus)");
  expect(defaultModelLabel(models, "older")).toBe("Default (older)");
  expect(defaultModelLabel([{ ...models[0], description: "Whatever the account offers" }])).toBe("Default");
  expect(defaultModelLabel([])).toBe("Default");
});

it("offers an effort for Codex and Copilot too, before and after they list their models", () => {
  for (const provider of ["codex", "copilot"] as const) {
    const bare = renderToStaticMarkup(<ProviderDefault provider={provider} saved={none} models={[]} />);
    const listed = renderToStaticMarkup(
      <ProviderDefault
        provider={provider}
        saved={none}
        models={[{ value: "default", label: "Default", description: "", efforts: ["xhigh"] }]}
      />,
    );

    expect(bare).toContain('<option value="high">high</option>');
    expect(listed).toContain('<option value="xhigh">xhigh</option>');
  }
});

it("lets a job choose a Codex or Copilot model, and shows nothing for Claude until it has a list", () => {
  const models = [{ value: "gpt-y", label: "GPT Y", description: "", efforts: ["low"] }];

  expect(renderToStaticMarkup(<ModelChoice provider="codex" models={models} saved={null} />)).toContain(
    '<option value="gpt-y">GPT Y</option>',
  );
  expect(renderToStaticMarkup(<ModelChoice provider="copilot" models={[]} saved={null} />)).toContain(
    '<option value="high">high</option>',
  );
  expect(renderToStaticMarkup(<ModelChoice provider="claude" models={[]} saved={null} />)).toBe("");
});

it("says which effort Default stands for, when the agent says", () => {
  const models = [
    { value: "default", label: "Default", description: "A · x", efforts: ["low", "high"], defaultEffort: "low" },
    { value: "b", label: "B", description: "", efforts: ["high"], defaultEffort: "high" },
    { value: "c", label: "C", description: "", efforts: ["high"] },
  ];

  expect(defaultEffortLabel(models, undefined, null)).toBe("Default (low)");
  expect(defaultEffortLabel(models, "b", null)).toBe("Default (high)");
  expect(defaultEffortLabel(models, "c", null)).toBe("Default");
  // The saved effort goes only with the saved model.
  expect(defaultEffortLabel(models, undefined, { model: null, effort: "high" })).toBe("Default (high)");
  expect(defaultEffortLabel(models, "b", { model: null, effort: "low" })).toBe("Default (high)");
  expect(defaultEffortLabel([], undefined, null)).toBe("Default");

  const html = renderToStaticMarkup(<ProviderDefault provider="codex" saved={none} models={models} />);
  expect(html).toContain("Default (low)");
});

it("shows only the agents that are switched on", () => {
  expect(enabledOf(["codex"], ["claude", "codex", "copilot"])).toEqual(["codex"]);
  expect(enabledOf(null, ["claude", "codex", "copilot"])).toEqual(["claude", "codex", "copilot"]);
  // An agent a job already has stays selectable, so the form never shows a blank.
  expect(enabledOf(["claude"], ["claude", "codex", "copilot"], "codex")).toEqual(["claude", "codex"]);
});
