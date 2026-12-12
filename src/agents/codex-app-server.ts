import { spawn } from "node:child_process";
import { jsonLines } from "../usage/limits.ts";
import { agentUser, asAgent, killAgentChild } from "./agent-user.ts";

export type CodexOptions = {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

/** Sends one request to `codex app-server` and returns its result. Nothing runs a model, so asking costs nothing. */
export function askCodex(options: CodexOptions, method: string, params?: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const run = asAgent(options.executable, ["app-server"], options.env);
    const child = spawn(run.executable, run.args, {
      cwd: options.cwd,
      env: options.env,
      detached: agentUser() !== undefined,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buffered = "";
    let settled = false;

    function settle(error?: Error, result?: unknown) {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      killAgentChild(child);

      if (error) {
        reject(error);
      } else {
        resolve(result);
      }
    }

    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const timer = setTimeout(
      () => settle(new Error(`Codex did not answer ${method} in time`)),
      options.timeoutMs ?? 30_000,
    );

    child.on("error", (error) => settle(error));
    child.on("close", () => settle(new Error(`Codex exited without answering ${method}`)));
    // The process may exit before reading the request.
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;

      if (buffered.length > 1_000_000) {
        settle(new Error("Codex's answer was too large"));
        return;
      }

      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";

      for (const message of jsonLines(lines.join("\n"))) {
        if (message.id === 2) {
          settle(undefined, message.result);
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "software-factory", version: "1" } } });
    send({ method: "initialized" });
    send({ id: 2, method, params });
  });
}
