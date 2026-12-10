const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { existsSync, readFileSync, unlinkSync } = require("node:fs");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { startAgent, startSupervisedCommand } = require("../src/agents/runner.ts");
const sessionId = "11111111-1111-4111-8111-111111111111";

async function waitForMarker(path) {
  for (let i = 0; i < 200; i++) {
    if (existsSync(path)) {
      return JSON.parse(readFileSync(path, "utf8"));
    }
    await delay(20);
  }
  throw new Error("Fake CLI did not start its descendant");
}

function assertGone(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

function settings(provider, mode, marker, timeoutMs = 5_000) {
  return {
    provider,
    executable: process.execPath,
    executableArguments: [resolve("test/agents-fake-cli.cjs")],
    cwd: process.cwd(),
    env: { FAKE_PROVIDER: provider, FAKE_MODE: mode, FAKE_MARKER: marker },
    timeoutMs,
    maxOutputBytes: mode === "tree-large" ? 128 : 10_000,
  };
}

async function exercise(provider, mode) {
  const marker = resolve(`test/agents-runner-${randomUUID()}.pid`);
  let ids;
  try {
    const timeout = mode === "tree-timeout" ? 1_500 : 5_000;
    const run = await startAgent(settings(provider, mode, marker, timeout), "prompt");
    const completion = assert.rejects(run.completion, mode === "tree-stop" ? /stopped/ :
      mode === "tree-timeout" ? /timed out/ : /output limit/);
    ids = await waitForMarker(marker);
    if (mode === "tree-stop") {
      process.kill(ids.cli, 0);
      process.kill(ids.descendant, 0);
      await Promise.all([run.stop(), run.stop()]);
    }
    await completion;
    assertGone(ids.cli);
    assertGone(ids.descendant);
    assertGone(ids.supervisor);
  } finally {
    if (existsSync(marker)) {
      unlinkSync(marker);
    }
  }
}

for (const provider of ["claude", "codex", "copilot"]) {
  test(`${provider}: start and resume retain prompt and session semantics`, async () => {
    const options = settings(provider, "normal", "");
    const prompt = "- test prompt\nwith second line";
    const started = await (await startAgent(options, prompt)).completion;
    const resumed = await (await startAgent(options, prompt, sessionId)).completion;
    const first = JSON.parse(started.stdout.split("\n")[0]);
    const second = JSON.parse(resumed.stdout.split("\n")[0]);
    assert.equal(first.input, prompt);
    assert.equal(second.input, prompt);
    assert.equal(resumed.sessionId, sessionId);
    assert.equal(first.args.some((arg) => arg.includes(prompt)), false);
    assert.equal(second.args.some((arg) => arg.includes(prompt)), false);
    if (provider === "copilot") {
      assert.deepEqual(first.args, [`--session-id=${started.sessionId}`]);
      assert.deepEqual(second.args, [`--resume=${sessionId}`]);
    }
  });

  test(`${provider}: stop waits for the entire owned process group`, async () => {
    await exercise(provider, "tree-stop");
  });
}

test("timeout terminates the owned process group", async () => {
  await exercise("claude", "tree-timeout");
});

test("Copilot refuses unsupported stdin prompts and interrupted stdin writes", async () => {
  const unavailable = settings("copilot", "normal", "");
  unavailable.env.FAKE_NO_STDIN = "1";
  await assert.rejects(startAgent(unavailable, "private"), /piped stdin prompt/);
  const run = await startAgent(settings("copilot", "no-read", ""), "private".repeat(150_000));
  await assert.rejects(run.completion, /EPIPE|EOF|broken pipe/i);
});

test("output overflow terminates the owned process group", async () => {
  await exercise("codex", "tree-large");
});

test("a completed CLI cannot leave process-group descendants running", async () => {
  const marker = resolve(`test/agents-runner-${randomUUID()}.pid`);
  try {
    const run = await startAgent(settings("copilot", "tree-exit", marker), "prompt");
    const result = await run.completion;
    const ids = await waitForMarker(marker);
    assert.ok(result.sessionId);
    assertGone(ids.cli);
    assertGone(ids.descendant);
    assertGone(ids.supervisor);
    await run.stop();
  } finally {
    if (existsSync(marker)) {
      unlinkSync(marker);
    }
  }
});

test("unexpected supervisor loss fails closed", async () => {
  const marker = resolve(`test/agents-runner-${randomUUID()}.pid`);
  let ids;
  try {
    const run = await startAgent(settings("copilot", "tree-stop", marker), "prompt");
    const completion = assert.rejects(run.completion, /supervisor exited unexpectedly/);
    ids = await waitForMarker(marker);
    process.kill(ids.supervisor, "SIGKILL");
    await completion;
    await assert.rejects(run.stop(), /could be safely terminated/);
  } finally {
    if (ids) {
      try {
        process.kill(-ids.supervisor, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") {
          throw error;
        }
      }
    }
    if (existsSync(marker)) {
      unlinkSync(marker);
    }
  }
});

test("abort during capability detection stops its process group and never launches the agent", async () => {
  const marker = resolve(`test/agents-runner-${randomUUID()}.pid`);
  const runMarker = resolve(`test/agents-runner-${randomUUID()}.pid`);
  const options = settings("claude", "wait", marker);
  options.env.FAKE_HELP_WAIT = "1";
  options.env.FAKE_RUN_MARKER = runMarker;
  const controller = new AbortController();
  try {
    const startup = startAgent(options, "prompt", undefined, controller.signal);
    const rejected = assert.rejects(startup, /aborted/);
    const ids = await waitForMarker(marker);
    controller.abort();
    await rejected;
    assertGone(ids.cli);
    assertGone(ids.descendant);
    assertGone(ids.supervisor);
    assert.equal(existsSync(runMarker), false);
  } finally {
    if (existsSync(marker)) {
      unlinkSync(marker);
    }
    if (existsSync(runMarker)) {
      unlinkSync(runMarker);
    }
  }
});

test("pre-aborted startup does not launch a CLI", async () => {
  const marker = resolve(`test/agents-runner-${randomUUID()}.pid`);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(startAgent(settings("copilot", "tree-stop", marker), "prompt", undefined, controller.signal));
  assert.equal(existsSync(marker), false);
});

test("aborting an active run waits for its process group to terminate", async () => {
  const marker = resolve(`test/agents-runner-${randomUUID()}.pid`);
  const controller = new AbortController();
  try {
    const run = await startAgent(settings("codex", "tree-stop", marker), "prompt", undefined, controller.signal);
    const completion = assert.rejects(run.completion, /aborted/);
    const ids = await waitForMarker(marker);
    controller.abort();
    await run.stop();
    await completion;
    assertGone(ids.cli);
    assertGone(ids.descendant);
    assertGone(ids.supervisor);
  } finally {
    if (existsSync(marker)) {
      unlinkSync(marker);
    }
  }
});

test("inherited streams from an escaped process fail termination closed", async () => {
  const marker = resolve(`test/agents-runner-${randomUUID()}.pid`);
  let ids;
  try {
    const run = await startAgent(settings("claude", "tree-escape", marker, 10_000), "prompt");
    const completion = assert.rejects(run.completion, /streams did not close/);
    ids = await waitForMarker(marker);
    await assert.rejects(run.stop(), /streams did not close/);
    await completion;
  } finally {
    if (ids) {
      try {
        process.kill(ids.descendant, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") {
          throw error;
        }
      }
    }
    if (existsSync(marker)) {
      unlinkSync(marker);
    }
  }
});

test("supervised commands preserve nonzero exit and bound output", async () => {
  const command = {
    executable: process.execPath,
    args: ["-e", "process.stdin.pipe(process.stderr); process.stdin.on('end', () => { process.exitCode = 7; });"],
    cwd: process.cwd(),
    env: {},
    input: "private input",
    timeoutMs: 5_000,
    maxOutputBytes: 100,
  };
  const result = await (await startSupervisedCommand(command)).completion;
  assert.equal(result.code, 7);
  assert.equal(result.stderr, "private input");
  assert.equal(result.stdout, "");

  const limited = { ...command, maxOutputBytes: 4 };
  await assert.rejects((await startSupervisedCommand(limited)).completion, /output limit/);
});

test("supervised command abort stops its owned process group", async () => {
  const marker = resolve(`test/agents-runner-${randomUUID()}.pid`);
  const controller = new AbortController();
  const agentSettings = settings("claude", "tree-stop", marker);
  const command = {
    executable: agentSettings.executable,
    args: agentSettings.executableArguments,
    cwd: agentSettings.cwd,
    env: agentSettings.env,
    timeoutMs: agentSettings.timeoutMs,
    maxOutputBytes: agentSettings.maxOutputBytes,
  };
  try {
    const run = await startSupervisedCommand(command, controller.signal);
    const completion = assert.rejects(run.completion, /aborted/);
    const ids = await waitForMarker(marker);
    controller.abort();
    await run.stop();
    await completion;
    assertGone(ids.cli);
    assertGone(ids.descendant);
    assertGone(ids.supervisor);
  } finally {
    if (existsSync(marker)) {
      unlinkSync(marker);
    }
  }
});
