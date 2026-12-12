import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { readCodexLimits } from "../src/agents/codex-limits.ts";
import { startAgent } from "../src/agents/runner.ts";
import { AgentLimitError, parseLimits } from "../src/usage/limits.ts";

const directory = mkdtempSync(join(tmpdir(), "factory-limits-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// The shape `claude --print --output-format stream-json` writes.
const limitEvent = (status: string, five: number, week: number) =>
  JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: {
      status,
      resetsAt: 1_797_010_200,
      rateLimitType: "five_hour",
      unifiedWindows: {
        five_hour: { utilization: five, resetsAt: 1_797_010_200, status },
        seven_day: { utilization: week, resetsAt: 1_797_501_600, status: "allowed" },
      },
    },
  });

test("Claude's rate limit events give both windows", () => {
  expect(parseLimits("claude", `${limitEvent("allowed", 0.09, 0.07)}\n`)).toEqual({
    reached: false,
    resetsAt: null,
    windows: [
      { window: "five_hour", used: 0.09, resetsAt: 1_797_010_200_000 },
      { window: "seven_day", used: 0.07, resetsAt: 1_797_501_600_000 },
    ],
  });
  expect(parseLimits("claude", limitEvent("rejected", 1, 0.5))).toMatchObject({
    reached: true,
    resetsAt: 1_797_010_200_000,
  });
  expect(parseLimits("claude", JSON.stringify({ type: "result", result: "done" }))).toBeUndefined();
});

function fakeClaude(body: string): string {
  const path = join(directory, `${randomUUID()}.cjs`);
  writeFileSync(
    path,
    `#!${process.execPath}\n
    if (process.argv.includes("--help")) {
      console.log("--print --output-format --resume --permission-mode");
    } else {
      ${body}
    }
  `,
  );
  chmodSync(path, 0o755);
  return path;
}

const config = (executable: string) => ({
  provider: "claude" as const,
  executable,
  cwd: directory,
  env: {} as NodeJS.ProcessEnv,
  timeoutMs: 20_000,
  maxOutputBytes: 10_000,
});

// A long run streams far more than the output limit; only the result and the limits are kept.
test("a streamed Claude run keeps its result and limits, however much it streams", async () => {
  const session = randomUUID();
  const executable = fakeClaude(`
    for (let i = 0; i < 50; i += 1) console.log(JSON.stringify({ type: "assistant", text: "x".repeat(1000) }));
    console.log(JSON.stringify({ type: "user", text: "y".repeat(40000) }));
    console.log(${JSON.stringify(limitEvent("allowed", 0.2, 0.1))});
    console.log(JSON.stringify({ type: "result", session_id: "${session}", result: "done", is_error: false }));
  `);
  const result = await (await startAgent(config(executable), "Do it")).completion;

  expect(result.sessionId).toBe(session);
  expect(JSON.parse(result.stdout)).toMatchObject({ type: "result", result: "done" });
  expect(result.limits?.windows).toHaveLength(2);
});

// A background task finishing after the answer makes Claude Code start another turn and print a second result.
test("a Claude run with more than one result uses the last one", async () => {
  const first = randomUUID();
  const session = randomUUID();
  const executable = fakeClaude(`
    console.log(JSON.stringify({ type: "result", session_id: "${first}", result: "first", is_error: false }));
    console.log(JSON.stringify({ type: "result", session_id: "${session}", result: "done", is_error: false }));
  `);
  const result = await (await startAgent(config(executable), "Do it")).completion;

  expect(result.sessionId).toBe(session);
});

test("a Claude run that ends in an error result says what it reported", async () => {
  const executable = fakeClaude(`
    console.log(JSON.stringify({ type: "result", subtype: "error_max_turns", session_id: "${randomUUID()}", result: "x", is_error: true }));
  `);
  const error = await (await startAgent(config(executable), "Do it")).completion.catch((reason: unknown) => reason);

  expect(String(error)).toContain("Invalid or unsuccessful claude CLI response: error_max_turns");
});

test("a run stopped by the usage limit says so, with the time it resets", async () => {
  const executable = fakeClaude(`
    console.log(${JSON.stringify(limitEvent("rejected", 1, 0.5))});
    console.log(JSON.stringify({ type: "result", session_id: "${randomUUID()}", result: "limit", is_error: true }));
    process.exitCode = 1;
  `);
  const error = await (await startAgent(config(executable), "Do it")).completion.catch((reason: unknown) => reason);

  expect(error).toBeInstanceOf(AgentLimitError);
  expect((error as AgentLimitError).limits.resetsAt).toBe(1_797_010_200_000);
});

test("any other failure is not taken for a limit", async () => {
  const executable = fakeClaude(`
    console.log(${JSON.stringify(limitEvent("allowed", 0.2, 0.1))});
    process.exitCode = 1;
  `);
  const error = await (await startAgent(config(executable), "Do it")).completion.catch((reason: unknown) => reason);

  expect(error).not.toBeInstanceOf(AgentLimitError);
  expect(String(error)).toContain("Agent process failed");
});

test("Codex saying the limit is hit is recognised", () => {
  const message = "You’ve hit your usage limit. Try again at 3:05 PM.";
  const stdout = `${JSON.stringify({ type: "error", message })}\n${JSON.stringify({ type: "turn.failed", error: { message } })}\n`;

  expect(parseLimits("codex", stdout)).toEqual({ reached: true, resetsAt: null, windows: [] });
  // An agent merely writing those words is not the limit.
  expect(parseLimits("codex", JSON.stringify({ type: "item.completed", item: { text: message } }))).toBeUndefined();
});

test("Copilot saying the limit is hit is recognised from its error output", () => {
  for (const stderr of [
    "You've run out of your included AI credits for the month. Manage budget: https://github.com/settings/copilot/features",
    "You've hit your session rate limit.",
    "You've reached your weekly rate limit.",
  ]) {
    expect(parseLimits("copilot", "", stderr)).toEqual({ reached: true, resetsAt: null, windows: [] });
  }

  expect(parseLimits("copilot", "", "Could not reach api.github.com")).toBeUndefined();
});

test("Codex usage windows are read from its app server", async () => {
  const executable = join(directory, `${randomUUID()}.cjs`);
  writeFileSync(
    executable,
    `#!${process.execPath}\n
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const request = JSON.parse(line);
      if (request.method === "account/rateLimits/read") {
        console.log(JSON.stringify({ method: "noise" }));
        console.log(JSON.stringify({ id: request.id, result: { rateLimits: {
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797010200 },
          secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1797501600 },
        } } }));
      }
    });
  `,
  );
  chmodSync(executable, 0o755);

  await expect(readCodexLimits({ executable, cwd: directory, env: {} as NodeJS.ProcessEnv })).resolves.toEqual({
    reached: true,
    resetsAt: 1_797_501_600_000,
    windows: [
      { window: "five_hour", used: 0.25, resetsAt: 1_797_010_200_000 },
      { window: "seven_day", used: 1, resetsAt: 1_797_501_600_000 },
    ],
  });
});

test("a failed run says why in the agent's own words, without the token it was given", async () => {
  const executable = fakeClaude(`
    console.log(JSON.stringify({ type: "result", session_id: "${randomUUID()}", is_error: true,
      result: "Invalid API key for ${["sk", "ant", "test", "0123456789abcdefghij"].join("-")}" }));
    process.exitCode = 1;
  `);
  const error = await (await startAgent(config(executable), "Do it")).completion.catch((reason: unknown) => reason);

  expect(String(error)).toContain("Agent process failed (exit 1, signal null): Invalid API key for ••••");
  expect(String(error)).not.toContain("0123456789");
});
