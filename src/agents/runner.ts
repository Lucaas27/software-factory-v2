import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { AgentLimitError, jsonLines, parseLimits, type AgentLimits } from "../usage/limits.ts";
import { parseUsage, type RunUsage } from "../usage/model.ts";
import { effortName, modelName } from "./model-names.ts";

export type AgentProvider = "claude" | "codex" | "copilot";

export type RunnerConfiguration = {
  provider: AgentProvider;
  executable: string;
  executableArguments?: readonly string[];
  cwd: string;
  // Only explicitly supplied variables are passed to the CLI and its children.
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes: number;
  // Claude only; left out, the CLI uses its own default.
  model?: string;
  effort?: string;
};

export type SupervisedCommandConfiguration = {
  executable: string;
  // Arguments are visible to process observers; pass sensitive input on stdin instead.
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes: number;
  input?: string;
};

export type SupervisedCommandResult = {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
};

export type SupervisedCommand = {
  completion: Promise<SupervisedCommandResult>;
  stop(): Promise<void>;
};

export type RunResult = {
  sessionId: string;
  stdout: string;
  stderr: string;
  usage?: RunUsage;
  limits?: AgentLimits;
};

export type AgentRun = {
  completion: Promise<RunResult>;
  // Not a hostile-code sandbox: escaped processes and remote work require separate isolation.
  stop(): Promise<void>;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const helpTimeoutMs = 5_000;
const helpOutputBytes = 256 * 1024;
const terminationTimeoutMs = 5_000;

// Keep the group leader alive until the parent signals it, avoiding reuse of a reaped CLI PID.
const supervisorScript = `
const { spawn } = require("node:child_process");
process.on("disconnect", () => {
  try { process.kill(-process.pid, "SIGKILL"); } catch { process.exit(1); }
});
process.once("message", ({ executable, args }) => {
  const cli = spawn(executable, args, { stdio: "inherit", shell: false });
  cli.once("error", (error) => process.send({ type: "error", message: error.message }));
  cli.once("exit", (code, signal) => process.send({ type: "exit", code, signal }));
});
`;

function assertSupportedPlatform(): void {
  if (!["linux", "darwin", "freebsd", "openbsd", "netbsd", "sunos", "aix"].includes(process.platform)) {
    throw new Error("Owned process-group supervision is unavailable on this platform");
  }
}

function assertSessionId(value: string): void {
  if (!uuid.test(value)) {
    throw new Error("A full UUID session ID is required");
  }
}

function validateExecution(config: Omit<RunnerConfiguration, "provider">): void {
  if (!config.executable || !isAbsolute(config.cwd) || !config.env) {
    throw new Error("An executable, absolute working directory, and explicit environment are required");
  }
  if (/\.(cmd|bat)$/i.test(config.executable)) {
    throw new Error("Shell scripts are not supported as CLI executables");
  }
  if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1 ||
      config.timeoutMs > 2_147_483_647 ||
      !Number.isSafeInteger(config.maxOutputBytes) || config.maxOutputBytes < 1) {
    throw new Error("A positive timeout and output limit are required");
  }
}

function launch(
  config: Omit<RunnerConfiguration, "provider">,
  args: string[],
  input: string,
  timeoutMs: number,
  maxOutputBytes: number,
  requireInput = false,
  signal?: AbortSignal,
  // Keeps only the stdout lines it accepts, so a long stream does not count against the output limit.
  keepLine?: (line: string) => boolean,
): SupervisedCommand {
  signal?.throwIfAborted();
  const child = spawn(process.execPath, ["-e", supervisorScript], {
    cwd: config.cwd,
    env: config.env,
    shell: false,
    detached: true,
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  let failure: Error | undefined;
  let bytes = 0;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let result: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let termination: Promise<void> | undefined;
  let settle: () => void = () => {};
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const completion = new Promise<SupervisedCommandResult>((resolve, reject) => {
    settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (failure) {
        reject(failure);
      } else if (result) {
        resolve({
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
          ...result,
        });
      } else {
        reject(new Error("Agent supervisor exited without a result"));
      }
    };
  });
  const terminate = (): Promise<void> => {
    if (termination) {
      return termination;
    }
    termination = (async () => {
      const pid = child.pid;
      if (!pid || child.exitCode !== null || child.signalCode !== null) {
        throw new Error("Agent supervisor exited before its process group could be safely terminated");
      }
      process.kill(-pid, "SIGKILL");
      const deadline = Date.now() + terminationTimeoutMs;
      for (;;) {
        try {
          process.kill(-pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            break;
          }
          throw error;
        }
        if (Date.now() >= deadline) {
          throw new Error("Agent process group did not terminate");
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await Promise.race([
        closed,
        new Promise<never>((_, reject) => setTimeout(
          () => reject(new Error("Agent process streams did not close after group termination")),
          Math.max(1, deadline - Date.now()),
        ).unref()),
      ]);
    })();
    termination.then(settle, (error: Error) => {
      failure = error;
      child.stdout!.destroy();
      child.stderr!.destroy();
      settle();
    });
    return termination;
  };
  const abort = (error: Error) => {
    failure ??= error;
    void terminate();
  };
  const onAbort = () => abort(new Error("Agent operation aborted"));
  const timer = setTimeout(() => abort(new Error("Agent process timed out")), timeoutMs);
  const collect = (target: Buffer[], chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > maxOutputBytes) {
      abort(new Error("Agent process exceeded the output limit"));
    } else {
      target.push(chunk);
    }
  };
  const filtered = keepLine && lineFilter(maxOutputBytes, keepLine, (line) => collect(stdout, Buffer.from(line)));
  child.stdout!.on("data", (chunk: Buffer) => filtered ? filtered.write(chunk) : collect(stdout, chunk));
  child.stdout!.on("end", () => filtered?.end());
  child.stderr!.on("data", (chunk: Buffer) => collect(stderr, chunk));
  child.on("message", (message: { type: string; code: number | null; signal: NodeJS.Signals | null }) => {
    if (message.type === "exit") {
      result = { code: message.code, signal: message.signal };
      void terminate();
    } else if (message.type === "error") {
      abort(new Error("Supervised executable failed to start"));
    }
  });
  child.on("error", (error) => {
    failure ??= error;
    if (!child.pid) {
      void closed.then(settle);
    } else {
      void terminate();
    }
  });
  child.on("exit", () => {
    if (!termination) {
      failure = new Error("Agent supervisor exited unexpectedly; process-group termination cannot be verified");
      child.stdout!.destroy();
      child.stderr!.destroy();
      void closed.then(settle);
    }
  });
  child.stdin!.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE" || requireInput) {
      abort(error);
    }
  });
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) {
    onAbort();
    return { completion, stop: terminate };
  }
  child.send({ executable: config.executable, args: [...(config.executableArguments ?? []), ...args] });
  child.stdin!.end(input);
  return {
    completion,
    async stop() {
      if (termination) {
        await termination;
        return;
      }
      failure = new Error("Supervised process stopped");
      await terminate();
    },
  };
}

// The streamed messages, which may be any length and are never needed.
const streamedMessage = /^\{"type":"(assistant|user|system|stream_event)"/;

/**
 * Splits a stream into lines and passes on those `keep` accepts. A streamed message longer than `limit` is dropped
 * whole; anything else that long is passed on, so the output limit still stops a runaway process.
 */
function lineFilter(limit: number, keep: (line: string) => boolean, pass: (line: string) => void) {
  let held: Buffer[] = [];
  let size = 0;
  let dropping = false;
  const finishLine = () => {
    const line = Buffer.concat(held).toString("utf8");

    if (!dropping && line && keep(line)) {
      pass(`${line}\n`);
    }

    held = [];
    size = 0;
    dropping = false;
  };
  const add = (part: Buffer) => {
    if (dropping) {
      return;
    }

    size += part.length;
    held.push(part);

    if (size > limit) {
      const text = Buffer.concat(held).toString("utf8");

      if (!streamedMessage.test(text)) {
        pass(text);
      }

      held = [];
      dropping = true;
    }
  };

  return {
    write(chunk: Buffer) {
      let start = 0;

      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        add(chunk.subarray(start, end));
        finishLine();
        start = end + 1;
      }

      add(chunk.subarray(start));
    },
    end: finishLine,
  };
}

/** Claude streams every message; only its result and its limit reports are needed. */
function keepClaudeLine(line: string): boolean {
  const [event] = jsonLines(line);

  return event !== undefined && (event.type === undefined || event.type === "result" || event.type === "rate_limit_event");
}

async function verifyHelp(
  config: RunnerConfiguration,
  args: string[],
  flags: string[],
  signal?: AbortSignal,
): Promise<string> {
  const { completion } = launch(config, args, "", helpTimeoutMs, helpOutputBytes, false, signal);
  const result = await completion;
  if (result.code !== 0 || flags.some((flag) => !result.stdout.includes(flag))) {
    throw new Error(`Required ${config.provider} CLI capability is unavailable: ${flags.join(", ")}`);
  }
  return result.stdout;
}

function sessionFromOutput(provider: AgentProvider, stdout: string, fallback?: string): string {
  if (provider === "copilot") {
    return fallback!;
  }
  try {
    if (provider === "claude") {
      const result: unknown = JSON.parse(stdout);
      if (typeof result === "object" && result !== null &&
          "session_id" in result && typeof result.session_id === "string" &&
          "is_error" in result && result.is_error === false) {
        assertSessionId(result.session_id);
        return result.session_id;
      }
    } else {
      let sessionId: string | undefined;
      let completed = false;
      for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
        const event: unknown = JSON.parse(line);
        if (typeof event !== "object" || event === null || !("type" in event)) {
          continue;
        }
        if (event.type === "thread.started" && "thread_id" in event && typeof event.thread_id === "string") {
          sessionId = event.thread_id;
        }
        if (event.type === "turn.completed") {
          completed = true;
        }
        if (event.type === "turn.failed" || event.type === "error") {
          throw new Error("Codex reported a failure");
        }
      }
      if (sessionId && completed) {
        assertSessionId(sessionId);
        return sessionId;
      }
    }
  } catch {
    throw new Error(`Invalid or unsuccessful ${provider} CLI response`);
  }
  throw new Error(`Missing session or successful result in ${provider} CLI response`);
}

export async function startAgent(
  config: RunnerConfiguration,
  prompt: string,
  sessionId?: string,
  signal?: AbortSignal,
): Promise<AgentRun> {
  signal?.throwIfAborted();
  if (!["claude", "codex", "copilot"].includes(config.provider)) {
    throw new Error("Unsupported agent provider");
  }
  validateExecution(config);
  assertSupportedPlatform();
  if (typeof prompt !== "string" || !prompt.trim() || prompt.includes("\0")) {
    throw new Error("A nonempty prompt without NUL characters is required");
  }
  if (sessionId !== undefined) {
    assertSessionId(sessionId);
  }

  let args: string[];
  let input = "";
  let expectedSession: string | undefined = sessionId;
  if (config.provider === "claude") {
    const choice = [
      ...(config.model ? ["--model", modelName.parse(config.model)] : []),
      ...(config.effort ? ["--effort", effortName.parse(config.effort)] : []),
    ];
    const options = choice.filter((_, index) => index % 2 === 0);
    await verifyHelp(
      config,
      ["--help"],
      ["--print", "--output-format", "--permission-mode", ...(sessionId ? ["--resume"] : []), ...options],
      signal,
    );
    // Nobody is there to approve anything, and without a mode every edit is refused. In auto mode Claude Code
    // screens each action and blocks risky ones. It is not a sandbox.
    args = [
      "--print", "--output-format", "stream-json", "--verbose", "--permission-mode", "auto",
      ...choice,
      ...(sessionId ? ["--resume", sessionId] : []),
    ];
    input = prompt;
  } else if (config.provider === "codex") {
    const choice = [
      ...(config.model ? ["--model", modelName.parse(config.model)] : []),
      ...(config.effort ? ["--config", `model_reasoning_effort="${effortName.parse(config.effort)}"`] : []),
    ];
    await verifyHelp(
      config,
      ["exec", "--help"],
      ["--json", "--cd", ...(sessionId ? ["resume"] : []), ...choice.filter((_, index) => index % 2 === 0)],
      signal,
    );
    if (sessionId) {
      await verifyHelp(config, ["exec", "resume", "--help"], ["SESSION_ID", "PROMPT"], signal);
    }
    args = ["exec", "--json", "-C", config.cwd, ...choice, ...(sessionId ? ["resume", sessionId] : []), "-"];
    input = prompt;
  } else {
    const model = config.model ? modelName.parse(config.model) : undefined;
    const help = await verifyHelp(
      config, ["--help"], [sessionId ? "--resume" : "--session-id", ...(model ? ["--model"] : [])], signal,
    );
    if (!/combine with -i,\s*-p,\s*or piped stdin/i.test(help)) {
      throw new Error("Required copilot CLI capability is unavailable: piped stdin prompt");
    }
    expectedSession ??= randomUUID();
    // Copilot's programmatic mode treats piped stdin as the prompt only without -p/--prompt.
    args = [sessionId ? `--resume=${sessionId}` : `--session-id=${expectedSession}`, ...(model ? [`--model=${model}`] : [])];
    input = prompt;
  }

  const launchConfig = config.provider === "copilot" ?
    { ...config, env: { ...config.env, COPILOT_DISABLE_RESUME_AUTO_CD: "1" } } : config;
  const { stop, completion: processCompletion } = launch(
    launchConfig,
    args,
    input,
    config.timeoutMs,
    config.maxOutputBytes,
    config.provider === "copilot",
    signal,
    config.provider === "claude" ? keepClaudeLine : undefined,
  );
  const completion = processCompletion.then((result) => {
    const limits = parseLimits(config.provider, result.stdout, result.stderr);
    // Claude's result is the one line of the stream that is not a limit report.
    const stdout = config.provider === "claude"
      ? result.stdout.split("\n").filter((line) => jsonLines(line)[0]?.type !== "rate_limit_event").join("\n").trim()
      : result.stdout;
    let actualSession: string;

    try {
      if (result.code !== 0) {
        throw new Error(`Agent process failed (exit ${result.code}, signal ${result.signal})`);
      }
      actualSession = sessionFromOutput(config.provider, stdout, expectedSession);
    } catch (error) {
      // A run that failed because the limit was reached is not the job's fault.
      throw limits?.reached ? new AgentLimitError(limits) : error;
    }
    if (sessionId && actualSession.toLowerCase() !== sessionId.toLowerCase()) {
      throw new Error("Agent resumed a different session");
    }
    return {
      sessionId: actualSession,
      stdout,
      stderr: result.stderr,
      usage: parseUsage(config.provider, stdout),
      limits,
    };
  });

  return { completion, stop };
}

export async function startSupervisedCommand(
  config: SupervisedCommandConfiguration,
  signal?: AbortSignal,
): Promise<SupervisedCommand> {
  signal?.throwIfAborted();
  validateExecution(config);
  assertSupportedPlatform();
  if (!Array.isArray(config.args) ||
      config.args.some((arg) => typeof arg !== "string" || arg.includes("\0")) ||
      (config.input !== undefined && typeof config.input !== "string")) {
    throw new Error("Invalid supervised command arguments or input");
  }
  return launch(
    config,
    [...config.args],
    config.input ?? "",
    config.timeoutMs,
    config.maxOutputBytes,
    config.input !== undefined,
    signal,
  );
}
