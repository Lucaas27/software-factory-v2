import { z } from "zod";

// Browser code imports this file, so it must not use anything from Node.
// What a job may ask for. Neither may start with "-", so a value can never be read as another option.
export const modelName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/, "Not a model name");
export const effortName = z.string().regex(/^[a-z]{1,20}$/, "Not an effort level");

export type AgentModel = {
  // Passed to the agent as it is. "default" stands for passing nothing.
  value: string;
  label: string;
  description: string;
  efforts: string[];
  // The effort the agent uses when none is chosen, if it says.
  defaultEffort?: string;
};

/** The effort levels offered for an agent that has not listed its models yet. Claude's depend on the model. */
export function fallbackEfforts(provider: string): string[] {
  return provider === "claude" ? [] : ["low", "medium", "high"];
}

export type ModelDefault = { model: string | null; effort: string | null };

export const modelDefaultInput = z
  .object({
    provider: z.enum(["claude", "codex", "copilot"]),
    model: modelName.nullable(),
    effort: effortName.nullable(),
  })
  .strict();

/** What "Default" stands for: the saved default, else the model the agent says is its own default. */
export function defaultModelLabel(models: AgentModel[], saved?: string | null): string {
  // The agent describes its default as "<model name> · <what it is for>".
  const own = models.find((item) => item.value === "default")?.description.split(" · ");
  const name = saved
    ? (models.find((item) => item.value === saved)?.label ?? saved)
    : own && own.length > 1
      ? own[0]
      : undefined;

  return name ? `Default (${name})` : "Default";
}

/** What an unset effort stands for: the saved default if it goes with this model, else the model's own. */
export function defaultEffortLabel(
  models: AgentModel[],
  model: string | undefined,
  saved: ModelDefault | null,
): string {
  const shown = model ?? saved?.model ?? undefined;
  const effort =
    !model && saved?.effort ? saved.effort : models.find((item) => item.value === (shown ?? "default"))?.defaultEffort;

  return effort ? `Default (${effort})` : "Default";
}
