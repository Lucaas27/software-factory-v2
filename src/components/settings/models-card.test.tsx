import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { defaultModelLabel } from "../../agents/model-names";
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
  const models = [{ value: "default", label: "Default (recommended)", description: "Sonnet 5.5 · Routine", efforts: [] }];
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
