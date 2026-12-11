import { spawn } from "node:child_process";
import { codexLimits, jsonLines, type AgentLimits } from "../usage/limits.ts";

/**
 * Asks Codex how much of its usage limit is used, through `codex app-server`'s `account/rateLimits/read`. Nothing
 * runs a model, so asking costs nothing.
 */
export function readCodexLimits(options: {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<AgentLimits | undefined> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.executable, ["app-server"], {
      cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "ignore"],
    });
    let buffered = "";
    let settled = false;

    function settle(error?: Error, limits?: AgentLimits) {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");

      if (error) {
        reject(error);
      } else {
        resolve(limits);
      }
    }

    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const timer = setTimeout(() => settle(new Error("Codex did not report its limits in time")),
      options.timeoutMs ?? 30_000);

    child.on("error", (error) => settle(error));
    child.on("close", () => settle(new Error("Codex exited without reporting its limits")));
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
          settle(undefined, codexLimits(message.result));
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "software-factory", version: "1" } } });
    send({ method: "initialized" });
    send({ id: 2, method: "account/rateLimits/read" });
  });
}
