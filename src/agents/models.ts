import { spawn } from "node:child_process";
import { z } from "zod";
import { effortName, modelName, type AgentModel } from "./model-names.ts";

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
    const child = spawn(
      options.executable,
      ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
      { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "ignore"] },
    );
    let buffered = "";
    let settled = false;

    function settle(models?: AgentModel[], error?: Error) {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");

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
          settle(answer.data.response.response.models.flatMap((entry) => {
            const model = listed.safeParse(entry);

            return model.success
              ? [{
                  value: model.data.value,
                  label: model.data.displayName,
                  description: model.data.description ?? "",
                  efforts: model.data.supportedEffortLevels ?? [],
                }]
              : [];
          }));
        }
      }
    });
    child.stdin.write(`${JSON.stringify({
      type: "control_request",
      request_id: "models",
      request: { subtype: "initialize" },
    })}\n`);
  });
}
