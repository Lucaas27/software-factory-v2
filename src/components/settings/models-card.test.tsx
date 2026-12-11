import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ProviderDefault } from "./models-card";

const none = { model: null, effort: null };

it("offers the model as a dropdown for every agent, never a typed box", () => {
  for (const provider of ["claude", "codex", "copilot"] as const) {
    const html = renderToStaticMarkup(<ProviderDefault provider={provider} saved={none} models={[]} />);

    expect(html).not.toContain("<input");
    expect(html).toContain("The agent&#x27;s own choice");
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
