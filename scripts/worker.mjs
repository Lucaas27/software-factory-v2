#!/usr/bin/env node
import { resolve } from "node:path";
import { enrollWorker, readWorkerBootstrapConfig, runWorker } from "../src/workers/bootstrap.ts";

let failureAlreadyReported = false;

function safeMessage(message) {
  let result = String(message).replace(/\b(?:worker|enroll)_[A-Za-z0-9_-]{43}\b/g, "[redacted]");
  for (const name of [
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "COPILOT_GITHUB_TOKEN",
    "FACTORY_GITHUB_PUBLISH_TOKEN",
    "FACTORY_BITBUCKET_PUBLISH_TOKEN",
  ]) {
    const secret = process.env[name];
    if (secret) {
      result = result.split(secret).join("[redacted]");
    }
  }
  return result.slice(0, 500);
}

function argumentsFor(argv) {
  const [action, ...rest] = argv;
  if (action !== "run" && action !== "enroll") {
    throw new Error("Usage: node scripts/worker.mjs <run|enroll> --config <path>");
  }
  if (rest.length !== 2 || rest[0] !== "--config" || !rest[1]) {
    throw new Error("Usage: node scripts/worker.mjs <run|enroll> --config <path>");
  }
  return { action, configPath: resolve(rest[1]) };
}

async function main() {
  const { action, configPath } = argumentsFor(process.argv.slice(2));
  const config = await readWorkerBootstrapConfig(configPath);
  if (action === "enroll") {
    await enrollWorker(config, { stdin: process.stdin });
    console.log("Worker enrolled; credential saved with mode 0600.");
    return;
  }

  const controller = new AbortController();
  const shutdown = () => controller.abort();
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  console.log("Worker started; polling for assigned work.");
  try {
    await runWorker(config, {
      signal: controller.signal,
      onResult(status, jobId) {
        if (status === "empty") {
          return;
        }
        const reason = status === "failed" ? " (verification command exited unsuccessfully)" : "";
        console.log(`Worker job ${jobId} status: ${status}${reason}.`);
      },
      onError(error, jobId) {
        failureAlreadyReported = true;
        console.error(`${jobId ? `Worker job ${jobId}` : "Worker"} failed: ${safeMessage(error.message)}`);
      },
      onShutdown(jobId) {
        if (jobId) {
          console.log(
            `Worker stopped after cleaning up job ${jobId}; its control-plane lease may expire as interrupted.`,
          );
        }
      },
    });
  } finally {
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
  }
  console.log("Worker stopped cleanly.");
}

main().catch((error) => {
  if (failureAlreadyReported) {
    process.exitCode = 1;
    return;
  }
  const message = safeMessage(error instanceof Error ? error.message : "Worker failed");
  console.error(`Worker: ${message}`);
  process.exitCode = 1;
});

