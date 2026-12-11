import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { test } from "vitest";
import {
  startAgent,
  startSupervisedCommand,
  type AgentProvider,
  type RunnerConfiguration,
} from "../src/agents/runner.ts";

const sessionId = "11111111-1111-4111-8111-111111111111";
const cwd = process.cwd();
const posixTest = test.skipIf(process.platform === "win32");

function config(provider: AgentProvider, mode?: string): RunnerConfiguration {
  return {
    provider,
    executable: process.execPath,
    executableArguments: [resolve(cwd, "test/agents-fake-cli.cjs")],
    cwd,
    env: { NODE_ENV: "test", FAKE_PROVIDER: provider, FAKE_MODE: mode },
    timeoutMs: 2000,
    maxOutputBytes: 10_000,
  };
}

for (const provider of ["claude", "codex", "copilot"] as const) {
  posixTest(`${provider} starts and resumes with noninteractive arguments`, async () => {
    const prompt = "- test prompt\nwith second line";
    const started = await (await startAgent(config(provider), prompt)).completion;
    const resumed = await (await startAgent(config(provider), prompt, sessionId)).completion;
    const first = JSON.parse(started.stdout.split("\n")[0]!);
    const second = JSON.parse(resumed.stdout.split("\n")[0]!);

    assert.match(started.sessionId, /^[0-9a-f-]{36}$/);
    assert.equal(resumed.sessionId, sessionId);
    if (provider === "claude") {
      assert.deepEqual(first.args, ["--print", "--output-format", "stream-json", "--verbose", "--permission-mode", "auto"]);
      assert.deepEqual(second.args, ["--print", "--output-format", "stream-json", "--verbose", "--permission-mode", "auto", "--resume", sessionId]);
      assert.equal(first.input, prompt);
    } else if (provider === "codex") {
      assert.deepEqual(first.args, ["exec", "--json", "-C", cwd, "-"]);
      assert.deepEqual(second.args, ["exec", "--json", "-C", cwd, "resume", sessionId, "-"]);
      assert.equal(first.input, prompt);
    } else {
      assert.deepEqual(first.args, [`--session-id=${started.sessionId}`]);
      assert.deepEqual(second.args, [`--resume=${sessionId}`]);
      assert.equal(first.input, prompt);
      assert.equal(second.input, prompt);
      assert.equal(second.disableResumeAutoCd, "1");
    }
  });

  posixTest(`${provider} fails closed when help lacks a capability`, async () => {
    const settings = config(provider);
    settings.env.FAKE_NO_CAPABILITY = "1";
    await assert.rejects(startAgent(settings, "prompt"), /capability is unavailable/);
  });

  posixTest(`${provider} reports process failures and refuses invalid sessions`, async () => {
    const run = await startAgent(config(provider, "fail"), "prompt");
    await assert.rejects(run.completion, /process failed/);
    await assert.rejects(startAgent(config(provider), "prompt", "--last"), /full UUID/);
  });
}

posixTest("Copilot refuses to start when piped prompt support is not advertised", async () => {
  const settings = config("copilot");
  settings.env.FAKE_NO_STDIN = "1";
  await assert.rejects(startAgent(settings, "private prompt"), /piped stdin prompt/);
});

posixTest("Copilot reports an interrupted stdin write", async () => {
  const run = await startAgent(config("copilot", "no-read"), "private".repeat(150_000));
  await assert.rejects(run.completion, /EPIPE|EOF|broken pipe/i);
});

for (const provider of ["claude", "codex"] as const) {
  posixTest(`${provider} rejects failed results and mismatched resumed sessions`, async () => {
    await assert.rejects((await startAgent(config(provider, "bad"), "prompt")).completion);
    await assert.rejects((await startAgent(config(provider, "different"), "prompt", sessionId)).completion, /different session/);
  });
}

posixTest("output and runtime are bounded", async () => {
  const limited = { ...config("claude", "large"), maxOutputBytes: 128 };
  await assert.rejects((await startAgent(limited, "prompt")).completion, /output limit/);
  const timed = { ...config("claude", "wait"), timeoutMs: 100 };
  await assert.rejects((await startAgent(timed, "prompt")).completion, /timed out/);
});

posixTest("missing executable and invalid settings fail explicitly", async () => {
  await assert.rejects(startAgent({ ...config("claude"), executable: "missing-cli-for-test" }, "prompt"));
  await assert.rejects(startAgent({ ...config("claude"), cwd: "relative" }, "prompt"), /absolute/);
  await assert.rejects(startAgent(config("claude"), " "), /nonempty prompt/);
});

posixTest("owned process-group supervision and cancellation", async () => {
  await promisify(execFile)(process.execPath, ["--test", resolve(cwd, "test/agents-process-tree.cjs")], {
    cwd,
    timeout: 30_000,
  });
}, 35_000);

test.skipIf(process.platform !== "win32")("Windows refuses unsupervised agent execution", async () => {
  for (const provider of ["claude", "codex", "copilot"] as const) {
    await assert.rejects(startAgent(config(provider), "prompt"), /supervision is unavailable/);
  }
  await assert.rejects(startSupervisedCommand({ ...config("claude"), args: [] }), /supervision is unavailable/);
});
