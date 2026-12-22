import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { agentUser, asAgent, killAgentChild } from "./agent-user.ts";
import { askCodex, type CodexOptions } from "./codex-app-server.ts";
import { type AgentModel, effortName, modelName } from "./model-names.ts";

const listed = z.object({
  value: modelName,
  displayName: z.string().max(200),
  description: z.string().max(500).optional(),
  supportedEffortLevels: z.array(effortName).max(20).optional(),
});

const initialized = z.object({
  type: z.literal("control_response"),
  response: z.object({ response: z.object({ models: z.array(z.unknown()).max(100) }) }),
});

/**
 * The model's name with its version. Signed in with a token, Claude names only the family ("Opus") and starts the
 * description with the full name ("Opus 5.5 · ..."). With a folder login the name already has the version.
 */
function claudeLabel(name: string, description = ""): string {
  const full = description.split(" · ")[0]!;

  return full.startsWith(`${name} `) && /^\d[\d.]*$/.test(full.slice(name.length + 1)) ? full : name;
}

/**
 * Asks Claude Code which models this sign-in can use. It answers the Agent SDK's "initialize" request before any
 * prompt is sent, so nothing runs a model. Entries that do not look as expected are left out.
 */
export function listClaudeModels(options: {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<AgentModel[]> {
  return new Promise((resolve, reject) => {
    const run = asAgent(
      options.executable,
      ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
      options.env,
    );
    const child = spawn(run.executable, run.args, {
      cwd: options.cwd,
      env: options.env,
      detached: agentUser() !== undefined,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buffered = "";
    let settled = false;

    function settle(models?: AgentModel[], error?: Error) {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      killAgentChild(child);

      if (models) {
        resolve(models);
      } else {
        reject(error);
      }
    }

    const timer = setTimeout(
      () => settle(undefined, new Error("Claude did not list its models in time")),
      options.timeoutMs ?? 30_000,
    );

    child.on("error", (error) => settle(undefined, error));
    child.on("close", () => settle(undefined, new Error("Claude exited without listing its models")));
    // The process may exit before reading the request.
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;

      if (buffered.length > 1_000_000) {
        settle(undefined, new Error("Claude's model list was too large"));

        return;
      }

      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";

      for (const line of lines) {
        let message: unknown;

        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }

        const answer = initialized.safeParse(message);

        if (answer.success) {
          settle(
            answer.data.response.response.models.flatMap((entry) => {
              const model = listed.safeParse(entry);

              return model.success
                ? [
                    {
                      value: model.data.value,
                      label: claudeLabel(model.data.displayName, model.data.description),
                      description: model.data.description ?? "",
                      efforts: model.data.supportedEffortLevels ?? [],
                    },
                  ]
                : [];
            }),
          );
        }
      }
    });
    child.stdin.write(
      `${JSON.stringify({
        type: "control_request",
        request_id: "models",
        request: { subtype: "initialize" },
      })}\n`,
    );
  });
}

const codexListed = z.object({
  id: modelName,
  displayName: z.string().max(200),
  description: z.string().max(500).optional(),
  isDefault: z.boolean().optional(),
  hidden: z.boolean().optional(),
  defaultReasoningEffort: effortName.nullish(),
  supportedReasoningEfforts: z
    .array(z.object({ reasoningEffort: effortName }))
    .max(20)
    .optional(),
});

/** Codex's own list, from its app server. It marks one model as the default. */
export async function listCodexModels(options: CodexOptions): Promise<AgentModel[]> {
  const { data } = z.object({ data: z.array(z.unknown()).max(100) }).parse(await askCodex(options, "model/list", {}));
  const listed = data.flatMap((entry) => {
    const model = codexListed.safeParse(entry);

    return model.success && !model.data.hidden ? [model.data] : [];
  });
  const models = listed.map((model) => ({
    value: model.id,
    label: model.displayName,
    description: model.description ?? "",
    efforts: model.supportedReasoningEfforts?.map((effort) => effort.reasoningEffort) ?? [],
    ...(model.defaultReasoningEffort ? { defaultEffort: model.defaultReasoningEffort } : {}),
  }));
  const standard = models[listed.findIndex((model) => model.isDefault)];

  // "Default" says which model it stands for, the way Claude's list does.
  return standard
    ? [
        { ...standard, value: "default", label: "Default", description: `${standard.label} · ${standard.description}` },
        ...models,
      ]
    : models;
}

// Copilot takes these for any model and says no more about each one.
const copilotEfforts = ["low", "medium", "high", "xhigh", "max"];

/**
 * The models Copilot's help lists for its `model` setting. Which of them an account may use depends on its plan, and
 * Copilot only says that when a run starts.
 */
export async function listCopilotModels(options: CodexOptions): Promise<AgentModel[]> {
  const run = asAgent(options.executable, ["help", "config"], options.env);
  const { stdout } = await promisify(execFile)(run.executable, run.args, {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: 1_000_000,
  });
  const section = stdout.split(/\n(?= {0,2}`)/).find((part) => part.trimStart().startsWith("`model`:")) ?? "";
  const names = [...section.matchAll(/^\s*- "([^"]+)"\s*$/gm)]
    .map((match) => match[1]!)
    .filter((name) => modelName.safeParse(name).success)
    .slice(0, 100);
  const entry = (value: string, label: string) => ({ value, label, description: "", efforts: copilotEfforts });

  return names.length ? [entry("default", "Default"), ...names.map((name) => entry(name, name))] : [];
}
