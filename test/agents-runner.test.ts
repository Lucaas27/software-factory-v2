import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { test } from "vitest";
import {
  type AgentProvider,
  type RunnerConfiguration,
  startAgent,
  startSupervisedCommand,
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
      assert.deepEqual(first.args, [
        "--print",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "auto",
      ]);
      assert.deepEqual(second.args, [
        "--print",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "auto",
        "--resume",
        sessionId,
      ]);
      assert.equal(first.input, prompt);
    } else if (provider === "codex") {
      const options = [
        "exec",
        "--json",
        "-C",
        cwd,
        "--approve-for-me",
        "-c",
        "sandbox_workspace_write.network_access=true",
        "-c",
        'shell_environment_policy.exclude=["CODEX_API_KEY","OPENAI_API_KEY"]',
      ];
      assert.deepEqual(first.args, [...options, "-"]);
      assert.deepEqual(second.args, [...options, "resume", sessionId, "-"]);
      assert.equal(first.input, prompt);
    } else {
      const options = [
        "--output-format=json",
        "--no-ask-user",
        "--allow-all-tools",
        "--assisted-approval",
        "--secret-env-vars=COPILOT_GITHUB_TOKEN",
      ];
      const usageFile = (args: string[]) => args.find((value) => value.startsWith("--usage-output-file="));
      assert.deepEqual(first.args, [`--session-id=${started.sessionId}`, ...options, usageFile(first.args)]);
      assert.deepEqual(second.args, [`--resume=${sessionId}`, ...options, usageFile(second.args)]);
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

posixTest("the folders a job writes to are opened to Codex and Copilot, and nothing else", async () => {
  const writable = ["/tmp/job.factory", "/tmp/repo/.git/objects"];
  const codex = await (await startAgent({ ...config("codex"), writableDirectories: writable }, "prompt")).completion;
  const copilot = await (await startAgent({ ...config("copilot"), writableDirectories: writable }, "prompt"))
    .completion;
  const codexArgs: string[] = JSON.parse(codex.stdout.split("\n")[0]!).args;
  const copilotArgs: string[] = JSON.parse(copilot.stdout.split("\n")[0]!).args;

  assert.ok(codexArgs.includes(`sandbox_workspace_write.writable_roots=${JSON.stringify(writable)}`));
  assert.deepEqual(
    copilotArgs.filter((value) => value.startsWith("--add-dir=")),
    writable.map((directory) => `--add-dir=${directory}`),
  );
});

posixTest("a chosen Copilot model and effort are passed on", async () => {
  const run = await startAgent({ ...config("copilot"), model: "gpt-5.4", effort: "high" }, "prompt");
  const args: string[] = JSON.parse((await run.completion).stdout.split("\n")[0]!).args;

  assert.ok(args.includes("--model=gpt-5.4"));
  assert.ok(args.includes("--reasoning-effort=high"));
});

for (const provider of ["codex", "copilot"] as const) {
  posixTest(`${provider}'s long stream of events does not count against the output limit`, async () => {
    const run = await startAgent(config(provider, "chatty"), "prompt");
    const result = await run.completion;

    assert.equal(result.reply, "All done.");
    assert.ok(!result.stdout.includes("noise"));
  });
}

posixTest("Copilot's token counts are read from its usage file", async () => {
  const result = await (await startAgent(config("copilot", "chatty"), "prompt")).completion;

  assert.deepEqual(result.usage, {
    inputTokens: 60,
    outputTokens: 7,
    cacheReadTokens: 40,
    cacheWriteTokens: 5,
    costUsd: null,
  });
});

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
    await assert.rejects(
      (await startAgent(config(provider, "different"), "prompt", sessionId)).completion,
      /different session/,
    );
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

posixTest(
  "owned process-group supervision and cancellation",
  async () => {
    await promisify(execFile)(process.execPath, ["--test", resolve(cwd, "test/agents-process-tree.cjs")], {
      cwd,
      timeout: 30_000,
    });
  },
  35_000,
);

test.skipIf(process.platform !== "win32")("Windows refuses unsupervised agent execution", async () => {
  for (const provider of ["claude", "codex", "copilot"] as const) {
    await assert.rejects(startAgent(config(provider), "prompt"), /supervision is unavailable/);
  }
  await assert.rejects(startSupervisedCommand({ ...config("claude"), args: [] }), /supervision is unavailable/);
});

posixTest("claude is given only the factory's connections, and may use their tools", async () => {
  const withConnections = {
    ...config("claude"),
    mcp: { configFile: "/factory/mcp.json", gatewayUrl: "http://gateway:3100", servers: ["supabase", "docs"] },
  };
  const run = await (await startAgent(withConnections, "prompt", sessionId)).completion;

  assert.deepEqual(JSON.parse(run.stdout.split("\n")[0]!).args.slice(4), [
    "--permission-mode",
    "auto",
    "--mcp-config",
    "/factory/mcp.json",
    "--strict-mcp-config",
    "--allowedTools",
    "mcp__supabase,mcp__docs",
    "--resume",
    sessionId,
  ]);
});

const connections = { gatewayUrl: "http://gateway:3100", servers: ["supabase", "my-docs"] };

posixTest("codex is told where each connection is, how to show its pass, and to call without asking", async () => {
  const run = await (await startAgent({ ...config("codex"), mcp: connections }, "prompt", sessionId)).completion;
  const args: string[] = JSON.parse(run.stdout.split("\n")[0]!).args;
  const settings = args.filter((_value, at) => args[at - 1] === "-c");

  for (const name of connections.servers) {
    assert.ok(settings.includes(`mcp_servers.${name}.url="http://gateway:3100/mcp/${name}"`));
    assert.ok(settings.includes(`mcp_servers.${name}.bearer_token_env_var="FACTORY_GATEWAY_PASS"`));
    assert.ok(settings.includes(`mcp_servers.${name}.default_tools_approval_mode="approve"`));
  }
  assert.ok(
    settings.includes('shell_environment_policy.exclude=["CODEX_API_KEY","OPENAI_API_KEY","FACTORY_GATEWAY_PASS"]'),
  );
  assert.deepEqual(args.slice(-3), ["resume", sessionId, "-"]);
});

posixTest("copilot is given the connections' file and may use their tools without asking", async () => {
  const withConnections = { ...config("copilot"), mcp: { ...connections, configFile: "/factory/mcp.json" } };
  const run = await (await startAgent(withConnections, "prompt")).completion;
  const args: string[] = JSON.parse(run.stdout.split("\n")[0]!).args;

  assert.deepEqual(
    args.filter((value) => /mcp|--allow-tool=/.test(value)),
    ["--additional-mcp-config=@/factory/mcp.json", "--allow-tool=supabase", "--allow-tool=my-docs"],
  );
});

posixTest("the pass does not show in the words of a failed run", async () => {
  const failing = {
    ...config("codex", "fail"),
    env: { ...config("codex", "fail").env, FACTORY_GATEWAY_PASS: "not-a-real-pass-value" },
    mcp: connections,
  };
  const run = await startAgent(failing, "prompt");

  await assert.rejects(run.completion, (error: Error) => !error.message.includes("not-a-real-pass-value"));
});

posixTest("copilot is never told to allow a name that means one of its own permissions", async () => {
  const mcp = {
    ...connections,
    servers: ["shell", "write", "docs", "github-mcp-server"],
    configFile: "/factory/m.json",
  };
  const run = await (await startAgent({ ...config("copilot"), mcp }, "prompt")).completion;
  const args: string[] = JSON.parse(run.stdout.split("\n")[0]!).args;

  assert.deepEqual(
    args.filter((value) => value.startsWith("--allow-tool=")),
    ["--allow-tool=docs"],
  );
});
