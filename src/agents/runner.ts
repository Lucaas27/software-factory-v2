import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { AgentLimitError, type AgentLimits, jsonLines, parseLimits } from "../usage/limits.ts";
import { parseCopilotUsage, parseUsage, type RunUsage } from "../usage/model.ts";
import { agentUser, agentUserFor, asAgent, killAgentGroup, readAgentBytes, removeAgentPath } from "./agent-user.ts";
import { describeFailure } from "./failure.ts";
import { effortName, modelName } from "./model-names.ts";
import { reservedNames } from "./reserved-names.ts";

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
  // Left out, the CLI uses its own default.
  model?: string;
  effort?: string;
  // The connections the factory gives the job: each is at `<gatewayUrl>/mcp/<name>`. Claude and Copilot read a file
  // that says so; Codex is told on its command line and reads the pass from `codexPassVariable`.
  mcp?: { gatewayUrl: string; servers: readonly string[]; configFile?: string };
  // Codex and Copilot only: the folders outside the working directory that the agent may write to.
  writableDirectories?: readonly string[];
  // The working directory is deliberately not a repository. Codex refuses to start in one unless told.
  outsideRepository?: boolean;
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

type SupervisedCommandResult = {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
};

export type SupervisedCommand = {
  completion: Promise<SupervisedCommandResult>;
  stop(): Promise<void>;
};

type RunResult = {
  sessionId: string;
  stdout: string;
  stderr: string;
  usage?: RunUsage;
  limits?: AgentLimits;
  // Codex and Copilot only: the agent's closing message.
  reply?: string;
};

export type AgentRun = {
  completion: Promise<RunResult>;
  // Not a hostile-code sandbox: escaped processes and remote work require separate isolation.
  stop(): Promise<void>;
};

export const codexPassVariable = "FACTORY_GATEWAY_PASS";

/** A run that was stopped because it took longer than it may. */
export class AgentTimeoutError extends Error {
  constructor() {
    super("Agent process timed out");
    this.name = "AgentTimeoutError";
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const helpTimeoutMs = 5_000;
const helpOutputBytes = 256 * 1024;
const terminationTimeoutMs = 5_000;

// Keep the group leader alive until the parent signals it, avoiding reuse of a reaped CLI PID.
const supervisorScript = `
const { spawn } = require("node:child_process");
let user;
process.on("disconnect", () => {
  // A command run as the agent user can only be stopped by that user.
  if (user) {
    require("node:child_process").spawnSync(
      "/usr/bin/sudo",
      ["-n", "-u", user, "--", "/bin/sh", "-c", "kill -s KILL -- -" + process.pid],
      { env: { PATH: "/usr/bin:/bin" } },
    );
  }
  try { process.kill(-process.pid, "SIGKILL"); } catch { process.exit(1); }
});
process.once("message", ({ executable, args, agent }) => {
  user = agent;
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
  if (
    !Number.isSafeInteger(config.timeoutMs) ||
    config.timeoutMs < 1 ||
    config.timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(config.maxOutputBytes) ||
    config.maxOutputBytes < 1
  ) {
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
  // Keeps only what it returns for each stdout line, so a long stream does not count against the output limit.
  keepLine?: (line: string) => string | undefined,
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
      await killAgentGroup(pid, config.cwd);
      try {
        process.kill(-pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          throw error;
        }
      }
      const deadline = Date.now() + terminationTimeoutMs;
      for (;;) {
        try {
          process.kill(-pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            break;
          }
          // A stopped agent process not yet reaped still belongs to the other user.
          if ((error as NodeJS.ErrnoException).code !== "EPERM" || !agentUser()) {
            throw error;
          }
        }
        if (Date.now() >= deadline) {
          throw new Error("Agent process group did not terminate");
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await Promise.race([
        closed,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Agent process streams did not close after group termination")),
            Math.max(1, deadline - Date.now()),
          ).unref(),
        ),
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
  const timer = setTimeout(() => abort(new AgentTimeoutError()), timeoutMs);
  const collect = (target: Buffer[], chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > maxOutputBytes) {
      abort(new Error("Agent process exceeded the output limit"));
    } else {
      target.push(chunk);
    }
  };
  const filtered = keepLine && lineFilter(maxOutputBytes, keepLine, (line) => collect(stdout, Buffer.from(line)));
  child.stdout!.on("data", (chunk: Buffer) => (filtered ? filtered.write(chunk) : collect(stdout, chunk)));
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
  child.send({
    ...asAgent(config.executable, [...(config.executableArguments ?? []), ...args], config.env, config.cwd),
    agent: agentUserFor(config.cwd),
  });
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
const streamedMessage = /^\{"type":"(assistant|user|system|stream_event|item|tool|session|instruction|hook)["._]/;

/**
 * Splits a stream into lines and passes on what `keep` returns for each. A streamed message longer than `limit` is dropped
 * whole; anything else that long is passed on, so the output limit still stops a runaway process.
 */
function lineFilter(limit: number, keep: (line: string) => string | undefined, pass: (line: string) => void) {
  let held: Buffer[] = [];
  let size = 0;
  let dropping = false;
  const finishLine = () => {
    const line = Buffer.concat(held).toString("utf8");

    const kept = !dropping && line ? keep(line) : undefined;

    if (kept) {
      pass(`${kept}\n`);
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

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

/** The text of a closing message, if this event carries one. */
function messageText(provider: AgentProvider, event: Record<string, unknown>): string | undefined {
  const item = record(event.item);
  const text =
    provider === "codex" && event.type === "item.completed" && item?.type === "agent_message"
      ? item.text
      : provider === "copilot" && event.type === "assistant.message"
        ? record(event.data)?.content
        : undefined;

  return typeof text === "string" && text.trim() ? text : undefined;
}

// Every CLI streams all it does. Only these events are needed afterwards.
const keptEvents: Record<AgentProvider, ReadonlySet<unknown>> = {
  claude: new Set([undefined, "result", "rate_limit_event"]),
  codex: new Set([undefined, "thread.started", "turn.completed", "turn.failed", "error"]),
  copilot: new Set([undefined, "session.start", "session.error", "result", "error"]),
};

function keptLine(provider: AgentProvider): (line: string) => string | undefined {
  return (line) => {
    const [event] = jsonLines(line);

    if (event === undefined) {
      return undefined;
    }

    if (keptEvents[provider].has(event.type)) {
      return line;
    }

    // A message is kept without the tool calls that may come with it, which can be long.
    const text = messageText(provider, event);

    if (text === undefined) {
      return undefined;
    }

    return JSON.stringify(
      provider === "codex"
        ? { type: event.type, item: { type: "agent_message", text } }
        : { type: event.type, data: { content: text } },
    );
  };
}

/** The job's connections as Codex settings. Their ticked tools are called without asking, as Claude's are. */
function codexConnections(mcp: RunnerConfiguration["mcp"]): string[] {
  return (mcp?.servers ?? []).flatMap((name) => {
    const server = `mcp_servers.${name}`;

    return [
      "-c",
      `${server}.url=${JSON.stringify(`${mcp!.gatewayUrl}/mcp/${name}`)}`,
      "-c",
      `${server}.bearer_token_env_var="${codexPassVariable}"`,
      "-c",
      `${server}.default_tools_approval_mode="approve"`,
    ];
  });
}

/** Codex runs commands in its own sandbox, which is read-only unless told otherwise. */
function codexSandbox(writable: readonly string[], hidden: readonly string[]): string[] {
  return [
    // Commands run in the sandbox; Codex screens by itself whatever needs more than that.
    "--approve-for-me",
    ...(writable.length ? ["-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(writable)}`] : []),
    // Installing dependencies and calling APIs need the network.
    "-c",
    "sandbox_workspace_write.network_access=true",
    // The sign-in, and the pass for connections, stay out of the commands the agent runs.
    "-c",
    `shell_environment_policy.exclude=${JSON.stringify(["CODEX_API_KEY", "OPENAI_API_KEY", ...hidden])}`,
  ];
}

async function readUsageFile(path: string): Promise<RunUsage | undefined> {
  try {
    const bytes = await readAgentBytes(path, helpOutputBytes);

    return bytes && parseCopilotUsage(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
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
      // More than one result can be printed (a background task finishing starts another turn): the last counts.
      const result = jsonLines(stdout)
        .filter((event) => event.type === "result" || "session_id" in event)
        .at(-1);
      if (typeof result?.session_id === "string" && result.is_error === false) {
        assertSessionId(result.session_id);
        return result.session_id;
      }
      // Only the kind of failure, never the agent's text.
      const kind = typeof result?.subtype === "string" && /^[a-z_]{1,40}$/.test(result.subtype) ? result.subtype : "";
      throw new Error(
        kind ? `Invalid or unsuccessful claude CLI response: ${kind}` : "Invalid or unsuccessful claude CLI response",
      );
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
  } catch (error) {
    throw provider === "claude" && error instanceof Error && error.message.startsWith("Invalid or unsuccessful")
      ? error
      : new Error(`Invalid or unsuccessful ${provider} CLI response`);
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
  let usageFile: string | undefined;
  const writable = config.writableDirectories ?? [];
  if (writable.some((directory) => !isAbsolute(directory) || /[\0\r\n]/.test(directory))) {
    throw new Error("Writable directories must be absolute paths");
  }
  if (config.provider === "claude") {
    const choice = [
      ...(config.model ? ["--model", modelName.parse(config.model)] : []),
      ...(config.effort ? ["--effort", effortName.parse(config.effort)] : []),
    ];
    const options = choice.filter((_, index) => index % 2 === 0);
    // Only these servers, whatever the repository or the account has set up, and their tools without being asked.
    const connections = config.mcp
      ? [
          "--mcp-config",
          config.mcp.configFile!,
          "--strict-mcp-config",
          "--allowedTools",
          config.mcp.servers.map((name) => `mcp__${name}`).join(","),
        ]
      : [];
    await verifyHelp(
      config,
      ["--help"],
      [
        "--print",
        "--output-format",
        "--permission-mode",
        ...(sessionId ? ["--resume"] : []),
        ...options,
        ...connections.filter((value) => value.startsWith("--")),
      ],
      signal,
    );
    // Nobody is there to approve anything, and without a mode every edit is refused. In auto mode Claude Code
    // screens each action and blocks risky ones. It is not a sandbox.
    args = [
      "--print",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "auto",
      ...connections,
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
      [
        "--json",
        "--cd",
        "--approve-for-me",
        ...(sessionId ? ["resume"] : []),
        ...choice.filter((_, index) => index % 2 === 0),
      ],
      signal,
    );
    if (sessionId) {
      await verifyHelp(config, ["exec", "resume", "--help"], ["SESSION_ID", "PROMPT"], signal);
    }
    args = [
      "exec",
      "--json",
      "-C",
      config.cwd,
      ...(config.outsideRepository ? ["--skip-git-repo-check"] : []),
      ...codexSandbox(writable, config.mcp ? [codexPassVariable] : []),
      ...codexConnections(config.mcp),
      ...choice,
      ...(sessionId ? ["resume", sessionId] : []),
      "-",
    ];
    input = prompt;
  } else {
    const model = config.model ? modelName.parse(config.model) : undefined;
    const effort = config.effort ? effortName.parse(config.effort) : undefined;
    // Added to whatever Copilot already has, and their tools used without being screened.
    const connections = config.mcp
      ? [
          `--additional-mcp-config=@${config.mcp.configFile!}`,
          // A connection saved before these names were refused is left to the screening.
          ...config.mcp.servers.filter((name) => !reservedNames.has(name)).map((name) => `--allow-tool=${name}`),
        ]
      : [];
    const help = await verifyHelp(
      config,
      ["--help"],
      [
        sessionId ? "--resume" : "--session-id",
        "--output-format",
        "--allow-all-tools",
        "--assisted-approval",
        "--no-ask-user",
        "--secret-env-vars",
        "--usage-output-file",
        ...(writable.length ? ["--add-dir"] : []),
        ...(model ? ["--model"] : []),
        ...(effort ? ["--reasoning-effort"] : []),
        ...(config.mcp ? ["--additional-mcp-config", "--allow-tool"] : []),
      ],
      signal,
    );
    if (!/combine with -i,\s*-p,\s*or piped stdin/i.test(help)) {
      throw new Error("Required copilot CLI capability is unavailable: piped stdin prompt");
    }
    expectedSession ??= randomUUID();
    usageFile = join(config.env.TMPDIR ?? tmpdir(), `factory-copilot-usage-${randomUUID()}.json`);
    // Copilot's programmatic mode treats piped stdin as the prompt only without -p/--prompt.
    // Without permission to use tools every command is refused. Assisted approval has a second model screen each
    // one first, like Claude's auto mode. It is not a sandbox.
    args = [
      sessionId ? `--resume=${sessionId}` : `--session-id=${expectedSession}`,
      "--output-format=json",
      "--no-ask-user",
      "--allow-all-tools",
      "--assisted-approval",
      "--secret-env-vars=COPILOT_GITHUB_TOKEN",
      ...writable.map((directory) => `--add-dir=${directory}`),
      ...(model ? [`--model=${model}`] : []),
      ...(effort ? [`--reasoning-effort=${effort}`] : []),
      ...connections,
      `--usage-output-file=${usageFile}`,
    ];
    input = prompt;
  }

  const launchConfig =
    config.provider === "copilot" ? { ...config, env: { ...config.env, COPILOT_DISABLE_RESUME_AUTO_CD: "1" } } : config;
  const { stop, completion: processCompletion } = launch(
    launchConfig,
    args,
    input,
    config.timeoutMs,
    config.maxOutputBytes,
    config.provider === "copilot",
    signal,
    keptLine(config.provider),
  );
  const completion = processCompletion
    .then(async (result) => {
      const limits = parseLimits(config.provider, result.stdout, result.stderr);
      // Claude's result is the one line of the stream that is not a limit report.
      const stdout =
        config.provider === "claude"
          ? result.stdout
              .split("\n")
              .filter((line) => jsonLines(line)[0]?.type !== "rate_limit_event")
              .join("\n")
              .trim()
          : result.stdout;
      let actualSession: string;

      try {
        if (result.code !== 0) {
          // The agent's own words, so a refused account or a bad token shows on the job and not only in a log.
          const why = describeFailure(
            config.provider,
            stdout,
            result.stderr,
            Object.entries(config.env)
              .filter(([name]) => /TOKEN|KEY|SECRET|PASSWORD|_PASS$/i.test(name))
              .flatMap(([, value]) => (value ? [value] : [])),
          );

          throw new Error(
            `Agent process failed (exit ${result.code}, signal ${result.signal})${why ? `: ${why}` : ""}`,
          );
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
        usage: usageFile ? await readUsageFile(usageFile) : parseUsage(config.provider, stdout),
        limits,
        reply: jsonLines(stdout)
          .flatMap((event) => messageText(config.provider, event) ?? [])
          .at(-1),
      };
    })
    .finally(() => usageFile && removeAgentPath(usageFile));

  return { completion, stop };
}

export async function startSupervisedCommand(
  config: SupervisedCommandConfiguration,
  signal?: AbortSignal,
): Promise<SupervisedCommand> {
  signal?.throwIfAborted();
  validateExecution(config);
  assertSupportedPlatform();
  if (
    !Array.isArray(config.args) ||
    config.args.some((arg) => typeof arg !== "string" || arg.includes("\0")) ||
    (config.input !== undefined && typeof config.input !== "string")
  ) {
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
