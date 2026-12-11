import { constants } from "node:fs";
import { access, lstat, mkdir, open, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { Readable } from "node:stream";
import { ZodError, z } from "zod";
import type { AgentProvider } from "../agents/runner.ts";
import {
  type SupervisedCommand,
  type SupervisedCommandConfiguration,
  startSupervisedCommand,
} from "../agents/runner.ts";
import { installCommitHooks } from "../delivery/commit-hook.ts";
import { executeOneJob, WorkerExecutionError, type WorkerExecutionOptions } from "./execution.ts";
import { homeProblems, readRepositoryConfigProblems } from "./isolation.ts";

const providers = ["claude", "codex", "copilot"] as const satisfies readonly AgentProvider[];
const providerCredentials: Record<AgentProvider, readonly string[]> = {
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  copilot: ["COPILOT_GITHUB_TOKEN"],
};
// Credentials the worker itself uses to push branches and open pull requests. Agents never receive them.
const publishTokenVariables = {
  github: "FACTORY_GITHUB_PUBLISH_TOKEN",
  bitbucket: "FACTORY_BITBUCKET_PUBLISH_TOKEN",
} as const;
const safeEnvironmentNames = ["PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TERM", "NO_COLOR", "TZ"] as const;
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const workerCredential = /^worker_[A-Za-z0-9_-]{43}$/;
const enrollmentToken = /^enroll_[A-Za-z0-9_-]{43}$/;
const maxHttpTimeout = 2_147_483_647;

const commandSchema = z
  .object({
    executable: z.string().min(1),
    args: z.array(z.string()).default([]),
    home: z.string().min(1),
    timeoutMs: z.number().int().min(1).max(maxHttpTimeout),
    maxOutputBytes: z.number().int().min(1).max(maxHttpTimeout),
  })
  .strict();
const bootstrapConfigSchema = z
  .object({
    apiUrl: z.string().url(),
    credentialFile: z.string().min(1),
    poll: z
      .object({
        minimumDelayMs: z.number().int().min(50).max(60_000).default(1_000),
        maximumDelayMs: z.number().int().min(50).max(300_000).default(30_000),
      })
      .strict()
      .default({ minimumDelayMs: 1_000, maximumDelayMs: 30_000 }),
    environment: z
      .object({
        path: z.string().min(1),
        tempDirectory: z.string().min(1).optional(),
        lang: z.string().min(1).optional(),
        timezone: z.string().min(1).optional(),
      })
      .strict(),
    repositories: z
      .array(
        z
          .object({
            repositoryId: z.string().min(1),
            repositoryPath: z.string().min(1),
            workspaceRoot: z.string().min(1),
            baseCommit: z.string().regex(commit),
          })
          .strict(),
      )
      .min(1),
    runners: z.partialRecord(z.enum(providers), commandSchema).refine((value) => Object.keys(value).length > 0),
    verification: z
      .object({
        executable: z.string().min(1),
        args: z.array(z.string()).default([]),
        home: z.string().min(1),
        timeoutMs: z.number().int().min(1).max(maxHttpTimeout),
        maxOutputBytes: z.number().int().min(1).max(maxHttpTimeout),
      })
      .strict(),
    // Author and committer for commits the agent makes. Use an address that is not tied to an AI tool.
    commitIdentity: z
      .object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .regex(/^[^\0\r\n<>]+$/),
        email: z
          .string()
          .trim()
          .min(3)
          .max(200)
          .regex(/^[^\s\0<>]+@[^\s\0<>]+$/),
      })
      .strict()
      .optional(),
    httpTimeoutMs: z.number().int().min(100).max(maxHttpTimeout).default(5_000),
    safetyMarginMs: z.number().int().min(1).max(maxHttpTimeout).default(1_000),
  })
  .strict()
  .superRefine((value, context) => {
    let origin: URL;
    try {
      origin = new URL(value.apiUrl);
    } catch {
      context.addIssue({
        code: "custom",
        path: ["apiUrl"],
        message: "Must be a valid http or https origin",
      });
      return;
    }
    if (
      !["https:", "http:"].includes(origin.protocol) ||
      origin.username ||
      origin.password ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash
    ) {
      context.addIssue({ code: "custom", path: ["apiUrl"], message: "Must be an http or https origin" });
    }
    for (const [label, path] of [
      ["credentialFile", value.credentialFile],
      ...value.repositories.flatMap((repository, index) => [
        [`repositories.${index}.repositoryPath`, repository.repositoryPath],
        [`repositories.${index}.workspaceRoot`, repository.workspaceRoot],
      ]),
      ...Object.entries(value.runners).map(([provider, runner]) => [`runners.${provider}.home`, runner.home]),
      ["verification.home", value.verification.home],
      ...(value.environment.tempDirectory
        ? [["environment.tempDirectory", value.environment.tempDirectory] as [string, string]]
        : []),
    ] as [string, string][]) {
      if (!isAbsolute(path) || /[\0\r\n]/.test(path)) {
        context.addIssue({
          code: "custom",
          path: [label],
          message: "Must be an absolute path without control characters",
        });
      }
    }
    if (value.poll.maximumDelayMs < value.poll.minimumDelayMs) {
      context.addIssue({ code: "custom", path: ["poll"], message: "Maximum poll delay must be at least the minimum" });
    }
    if (new Set(value.repositories.map((repository) => repository.repositoryId)).size !== value.repositories.length) {
      context.addIssue({ code: "custom", path: ["repositories"], message: "Repository IDs must be unique" });
    }
    const homes = [...Object.values(value.runners).map((runner) => runner.home), value.verification.home];
    if (new Set(homes).size !== homes.length) {
      context.addIssue({
        code: "custom",
        path: ["runners"],
        message: "Each provider must have a separate HOME directory",
      });
    }
    const commandValues = [
      value.environment.path,
      value.environment.tempDirectory,
      value.environment.lang,
      value.environment.timezone,
      ...Object.values(value.runners).flatMap((runner) => [runner.executable, ...runner.args]),
      value.verification.executable,
      ...value.verification.args,
    ];
    if (commandValues.some((entry) => entry !== undefined && /[\0\r\n]/.test(entry))) {
      context.addIssue({
        code: "custom",
        path: ["environment"],
        message: "Commands and environment values cannot contain control characters",
      });
    }
  });

export type WorkerBootstrapConfig = z.infer<typeof bootstrapConfigSchema>;

export class WorkerBootstrapError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkerBootstrapError";
  }
}

export function parseWorkerBootstrapConfig(input: unknown): WorkerBootstrapConfig {
  return bootstrapConfigSchema.parse(input);
}

export async function readWorkerBootstrapConfig(path: string): Promise<WorkerBootstrapConfig> {
  if (!isAbsolute(path) || /[\0\r\n]/.test(path)) {
    throw new WorkerBootstrapError("Worker config path must be absolute");
  }
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch {
    throw new WorkerBootstrapError("Unable to read worker config file");
  }
  try {
    return parseWorkerBootstrapConfig(JSON.parse(contents) as unknown);
  } catch (error) {
    if (error instanceof WorkerBootstrapError) {
      throw error;
    }
    if (error instanceof ZodError) {
      const issue = error.issues[0];
      const field = issue?.path.length ? issue.path.join(".") : "configuration";
      const reason = issue?.message ?? "Invalid value";
      throw new WorkerBootstrapError(`Worker config validation failed at ${field}: ${reason}`, { cause: error });
    }
    throw new WorkerBootstrapError("Worker config is invalid", { cause: error });
  }
}

function assertPosix(): void {
  if (process.platform === "win32" || typeof process.getuid !== "function") {
    throw new WorkerBootstrapError("The worker bootstrap requires POSIX file permissions and process supervision");
  }
}

function assertApiUrl(apiUrl: string): URL {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new WorkerBootstrapError("Worker API URL is invalid");
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new WorkerBootstrapError("Worker API URL must be an http or https origin without credentials or query");
  }
  return url;
}

async function assertCredentialDestination(path: string): Promise<void> {
  const parent = dirname(path);
  try {
    const info = await stat(parent);
    if (!info.isDirectory()) {
      throw new WorkerBootstrapError("Credential file parent must be an existing directory");
    }
    await access(parent, constants.W_OK | constants.X_OK);
  } catch (error) {
    if (error instanceof WorkerBootstrapError) {
      throw error;
    }
    throw new WorkerBootstrapError("Credential file parent must exist and be writable by the worker");
  }
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw new WorkerBootstrapError("Credential file destination cannot be checked safely");
  }
  throw new WorkerBootstrapError("Credential file already exists; remove it before enrolling a worker");
}

async function readEnrollmentToken(input: Readable): Promise<string> {
  if ("isTTY" in input && input.isTTY) {
    throw new WorkerBootstrapError("Enrollment token must be piped through stdin to avoid terminal echo");
  }
  let value = "";
  try {
    for await (const chunk of input) {
      value += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (Buffer.byteLength(value) > 128) {
        input.destroy();
        throw new WorkerBootstrapError("Enrollment stdin must contain exactly one token line");
      }
    }
  } catch (error) {
    if (error instanceof WorkerBootstrapError) {
      throw error;
    }
    throw new WorkerBootstrapError("Unable to read enrollment token from stdin");
  }
  const normalized = value.replace(/\r?\n$/, "");
  if (!enrollmentToken.test(normalized)) {
    throw new WorkerBootstrapError("Enrollment stdin must contain exactly one valid token line");
  }
  return normalized;
}

async function createCredentialFile(path: string, credential: string): Promise<void> {
  let handle;
  try {
    handle = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    await handle.chmod(0o600);
    await handle.writeFile(`${credential}\n`, { encoding: "utf8" });
    await handle.sync();
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (info.mode & 0o777) !== 0o600 ||
      (typeof process.getuid === "function" && info.uid !== process.getuid())
    ) {
      throw new WorkerBootstrapError("Credential file permissions or ownership are unsafe");
    }
  } catch (error) {
    if (error instanceof WorkerBootstrapError) {
      throw error;
    }
    throw new WorkerBootstrapError(
      "Credential file could not be created exclusively; the one-time enrollment may already be consumed",
      { cause: error },
    );
  } finally {
    await handle?.close();
  }
}

export async function enrollWorker(
  config: WorkerBootstrapConfig,
  options: { stdin: Readable; fetch?: typeof fetch },
): Promise<void> {
  assertPosix();
  const url = assertApiUrl(config.apiUrl);
  await assertCredentialDestination(config.credentialFile);
  const token = await readEnrollmentToken(options.stdin);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let response: Response;
  let body: unknown;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new WorkerBootstrapError("Enrollment request timed out; do not retry this token"));
      }, config.httpTimeoutMs);
    });
    response = await Promise.race([
      (options.fetch ?? fetch)(`${url.origin}/api/v1/workers/enroll`, {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      }),
      timeout,
    ]);
    if (!response.ok) {
      throw new WorkerBootstrapError(`Enrollment was rejected (${response.status}); issue a new token if needed`);
    }
    body = (await Promise.race([response.json(), timeout])) as unknown;
  } catch (error) {
    if (error instanceof WorkerBootstrapError) {
      throw error;
    }
    throw new WorkerBootstrapError("Enrollment request failed or its outcome is unknown; do not retry this token", {
      cause: error,
    });
  } finally {
    clearTimeout(timer!);
  }
  const parsed = z
    .object({ credential: z.string().regex(workerCredential) })
    .passthrough()
    .safeParse(body);
  if (!parsed.success) {
    throw new WorkerBootstrapError("Enrollment response did not contain a valid credential; do not retry this token");
  }
  await createCredentialFile(config.credentialFile, parsed.data.credential);
}

function credentialVariables(provider: AgentProvider): readonly string[] {
  return providerCredentials[provider];
}

// Where each agent CLI keeps its own sign-in. Pinned inside the agent's HOME so that a login made for the factory
// (see `npm run local -- login`) is kept apart from the person's own login, also in the macOS Keychain.
export function loginDirectory(provider: AgentProvider, home: string): { name: string; path: string } | undefined {
  if (provider === "claude") {
    return { name: "CLAUDE_CONFIG_DIR", path: join(home, ".claude") };
  }

  if (provider === "codex") {
    return { name: "CODEX_HOME", path: join(home, ".codex") };
  }

  if (provider === "copilot") {
    return { name: "COPILOT_HOME", path: join(home, ".copilot") };
  }

  return undefined;
}

function safeEnvironment(
  config: WorkerBootstrapConfig,
  home: string,
  provider?: AgentProvider,
): Record<string, string> {
  const environment: Record<string, string> = {
    PATH: config.environment.path,
    HOME: home,
  };
  const login = provider && loginDirectory(provider, home);

  if (login) {
    environment[login.name] = login.path;
  }
  if (config.environment.tempDirectory) {
    environment.TMPDIR = config.environment.tempDirectory;
  }
  if (config.environment.lang) {
    environment.LANG = config.environment.lang;
  }
  if (config.environment.timezone) {
    environment.TZ = config.environment.timezone;
  }
  for (const name of safeEnvironmentNames) {
    if (name === "PATH" || name === "TMPDIR" || name === "LANG" || name === "TZ") {
      continue;
    }
    const value = process.env[name];
    if (value && !/[\0\r\n]/.test(value)) {
      environment[name] = value;
    }
  }
  return environment;
}

function publishTokens(): Partial<Record<"github" | "bitbucket", string>> {
  const result: Partial<Record<"github" | "bitbucket", string>> = {};

  for (const [provider, name] of Object.entries(publishTokenVariables)) {
    const value = process.env[name];

    if (value && !/[\s\0]/.test(value)) {
      result[provider as "github" | "bitbucket"] = value;
    }
  }

  return result;
}

function providerEnvironment(provider: AgentProvider): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of credentialVariables(provider)) {
    const value = process.env[name];
    if (value) result[name] = value;
  }
  return result;
}

function assertNoSecretArguments(
  config: WorkerBootstrapConfig,
  credential: string,
  runnerOptions: WorkerExecutionOptions["runners"],
): void {
  const secrets = [
    credential,
    ...Object.values(publishTokens()),
    ...providers.flatMap((provider) =>
      credentialVariables(provider)
        .map((name) => process.env[name])
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  const commands = [
    ...Object.values(runnerOptions ?? {}).flatMap((runner) => [
      runner.executable,
      ...(runner.executableArguments ?? []),
    ]),
    config.verification.executable,
    ...config.verification.args,
  ];
  const environmentValues = [
    ...Object.values(runnerOptions ?? {}).flatMap((runner) => Object.values(runner.env ?? {})),
    ...Object.values(safeEnvironment(config, config.verification.home)),
  ].filter((value): value is string => typeof value === "string");
  if ([...commands, ...environmentValues].some((value) => secrets.some((secret) => value.includes(secret)))) {
    throw new WorkerBootstrapError(
      "A command argument contains a credential; secrets must use the scoped provider environment",
    );
  }
}

function substituteVerificationArgument(
  value: string,
  context: { workspace: string; repositoryId: string; jobId: string; provider: string; baseCommit: string },
): string {
  return value.replace(
    /\{(workspace|repositoryId|jobId|provider|baseCommit)\}/g,
    (_match, key: keyof typeof context) => context[key],
  );
}

export async function runVerifier(
  config: WorkerBootstrapConfig,
  input: Parameters<NonNullable<WorkerExecutionOptions["verify"]>>[0],
  signal: AbortSignal,
  start: typeof startSupervisedCommand = startSupervisedCommand,
  credential?: string,
  resolvedBaseCommits: ReadonlyMap<string, string> = new Map(),
): Promise<boolean> {
  const resolvedBase = resolvedBaseCommits.get(input.job.repositoryId);
  const mapping =
    config.repositories.find((repository) => repository.repositoryId === input.job.repositoryId) ??
    (resolvedBase ? { repositoryId: input.job.repositoryId, baseCommit: resolvedBase } : undefined);
  if (!mapping) {
    throw new WorkerBootstrapError("No trusted repository mapping for verification");
  }
  const environment = safeEnvironment(config, config.verification.home);
  const args = config.verification.args.map((arg) =>
    substituteVerificationArgument(arg, {
      workspace: input.workspace.path,
      repositoryId: mapping.repositoryId,
      jobId: input.job.id,
      provider: input.job.provider,
      baseCommit: mapping.baseCommit,
    }),
  );
  const secrets = [
    ...(credential ? [credential] : []),
    ...Object.values(publishTokens()),
    ...providers.flatMap((provider) =>
      credentialVariables(provider)
        .map((name) => process.env[name])
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  if ([...args, ...Object.values(environment)].some((value) => secrets.some((secret) => value.includes(secret)))) {
    throw new WorkerBootstrapError("Verification command contains a credential");
  }
  const command: SupervisedCommandConfiguration = {
    executable: config.verification.executable,
    args,
    cwd: input.workspace.path,
    env: { NODE_ENV: "production", ...environment },
    timeoutMs: config.verification.timeoutMs,
    maxOutputBytes: config.verification.maxOutputBytes,
  };
  let processRun: SupervisedCommand | undefined;
  let stopping: Promise<void> | undefined;
  const stopProcess = () => {
    if (!processRun) {
      return Promise.resolve();
    }
    stopping ??= processRun.stop();
    return stopping;
  };
  try {
    processRun = await start(command, signal);
    const result = await processRun.completion;
    return result.code === 0 && result.signal === null;
  } catch (error) {
    if (signal.aborted) {
      try {
        await stopProcess();
      } catch (cleanupError) {
        throw new WorkerBootstrapError("Verifier process-group cleanup could not be confirmed", {
          cause: cleanupError,
        });
      }
      return false;
    }
    throw new WorkerBootstrapError(
      "Supervised verification command failed; check its executable, timeout, and output limit",
      { cause: error },
    );
  } finally {
    if (processRun && signal.aborted) {
      await stopProcess();
    }
  }
}

const checkTimeoutMs = 15 * 60 * 1000;
const checkOutputBytes = 8 * 1024 * 1024;

/**
 * Runs one repository quality gate with `/bin/sh -c` in the job's checkout, with the verifier's HOME and the job's
 * own variables. Publishing tokens and agent sign-ins are never given to it. A timeout or too much output fails it.
 */
export async function runQualityCheck(
  config: WorkerBootstrapConfig,
  input: Parameters<NonNullable<WorkerExecutionOptions["runCheck"]>>[0],
  start: typeof startSupervisedCommand = startSupervisedCommand,
  credential?: string,
): Promise<{ passed: boolean; output: string }> {
  const environment = { ...input.environment, ...safeEnvironment(config, config.verification.home), CI: "1" };
  const secrets = [
    ...(credential ? [credential] : []),
    ...Object.values(publishTokens()),
    ...providers.flatMap((provider) =>
      credentialVariables(provider)
        .map((name) => process.env[name])
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  if (secrets.some((secret) => input.command.includes(secret))) {
    return { passed: false, output: "The check command contains a credential, so it was not run." };
  }
  let run: SupervisedCommand | undefined;
  try {
    run = await start(
      {
        executable: "/bin/sh",
        args: ["-c", input.command],
        cwd: input.workspace.path,
        env: environment as unknown as NodeJS.ProcessEnv,
        timeoutMs: checkTimeoutMs,
        maxOutputBytes: checkOutputBytes,
      },
      input.signal,
    );
    const result = await run.completion;
    const output = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`.trim();
    return { passed: result.code === 0 && result.signal === null, output };
  } catch (error) {
    if (input.signal.aborted) {
      await run?.stop().catch(() => {});
      return { passed: false, output: "The check was stopped." };
    }
    const message = error instanceof Error ? error.message : "";
    const reason = /timed out/.test(message)
      ? "it ran for more than 15 minutes"
      : /output limit/.test(message)
        ? "it printed more than 8 MB"
        : "it could not be run";
    return { passed: false, output: `The check did not finish: ${reason}.` };
  }
}

async function readCredential(path: string): Promise<string> {
  let data: string;
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (info.mode & 0o777) !== 0o600 ||
      (typeof process.getuid === "function" && info.uid !== process.getuid())
    ) {
      throw new WorkerBootstrapError("Credential file must be a regular file owned by this user with mode 0600");
    }
    data = await handle.readFile("utf8");
  } catch (error) {
    if (error instanceof WorkerBootstrapError) {
      throw error;
    }
    throw new WorkerBootstrapError("Credential file is unavailable");
  } finally {
    await handle?.close();
  }
  const credential = data.replace(/\r?\n$/, "");
  if (!workerCredential.test(credential)) {
    throw new WorkerBootstrapError("Credential file does not contain a valid worker credential");
  }
  return credential;
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(done, milliseconds);
    const onAbort = () => done();
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Refuses to start when an agent could reach the account's own logins or a repository holds credentials. */
async function assertIsolated(config: WorkerBootstrapConfig): Promise<void> {
  const problems = [
    ...(
      await Promise.all([
        ...Object.entries(config.runners).map(([provider, runner]) =>
          homeProblems(`The ${provider} agent`, runner.home),
        ),
        homeProblems("The verifier", config.verification.home),
      ])
    ).flat(),
    ...(
      await Promise.all(
        config.repositories.map(async (repository) => {
          try {
            const keys = await readRepositoryConfigProblems(repository.repositoryPath);

            return keys.length
              ? [
                  `Repository ${repository.repositoryId} has Git config that carries credentials or redirects pushes: ${keys.slice(0, 5).join(", ")}.`,
                ]
              : [];
          } catch {
            return [`Repository ${repository.repositoryId} could not be inspected; check its path.`];
          }
        }),
      )
    ).flat(),
  ];

  if (problems.length) {
    throw new WorkerBootstrapError(`Agent isolation check failed:\n- ${problems.join("\n- ")}`);
  }
}

export async function runWorker(
  config: WorkerBootstrapConfig,
  options: {
    signal: AbortSignal;
    fetch?: typeof fetch;
    execute?: typeof executeOneJob;
    // Finds a trusted checkout for a repository that is not in the config (used by local mode).
    resolveRepository?: WorkerExecutionOptions["resolveRepository"];
    // Publishing tokens kept somewhere other than the environment (local mode: Settings). The environment wins.
    publishTokens?: () => Partial<Record<"github" | "bitbucket", string>>;
    // Agent logins kept somewhere other than the environment (local mode: Settings). The environment wins.
    agentCredentials?: () => Partial<Record<AgentProvider, Record<string, string>>>;
    // The configured agents that can run a job right now. Absent: all of them.
    readyProviders?: () => readonly AgentProvider[];
    // More folders Codex and Copilot may write to.
    writableDirectories?: readonly string[];
    startVerifier?: typeof startSupervisedCommand;
    wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
    random?: () => number;
    onResult?: (status: "empty" | "ready" | "failed" | "limited", jobId?: string) => void;
    onError?: (error: Error, jobId?: string) => void;
    onShutdown?: (jobId?: string) => void;
  },
): Promise<void> {
  assertPosix();
  const credential = await readCredential(config.credentialFile);
  await assertIsolated(config);

  for (const [provider, runner] of Object.entries(config.runners)) {
    const login = loginDirectory(provider as AgentProvider, runner.home);

    if (login) {
      await mkdir(login.path, { recursive: true, mode: 0o700 });
    }
  }

  const repositories = new Map(
    await Promise.all(
      config.repositories.map(
        async ({ repositoryId, ...repository }) =>
          [repositoryId, { ...repository, hooksPath: await installCommitHooks(repository.workspaceRoot) }] as const,
      ),
    ),
  );
  const runners = Object.fromEntries(
    Object.entries(config.runners).map(([provider, runner]) => [
      provider,
      {
        executable: runner.executable,
        executableArguments: runner.args,
        timeoutMs: runner.timeoutMs,
        maxOutputBytes: runner.maxOutputBytes,
        env: safeEnvironment(config, runner.home, provider as AgentProvider),
      },
    ]),
  ) as WorkerExecutionOptions["runners"];
  assertNoSecretArguments(config, credential, runners);
  // Read for each job, so a login saved in Settings is used without a restart.
  const providerAuth = () => {
    const stored = options.agentCredentials?.() ?? {};

    return Object.fromEntries(
      providers.map((provider) => [provider, { ...stored[provider], ...providerEnvironment(provider) }]),
    ) as WorkerExecutionOptions["providerCredentials"];
  };
  const execute = options.execute ?? executeOneJob;
  const wait = options.wait ?? delay;
  const random = options.random ?? Math.random;
  const fetcher = options.fetch ?? fetch;
  const resolvedBaseCommits = new Map<string, string>();
  const resolveRepository: WorkerExecutionOptions["resolveRepository"] = options.resolveRepository
    ? async (target, repositoryId) => {
        const repository = await options.resolveRepository!(target, repositoryId);

        if (repository) {
          resolvedBaseCommits.set(repositoryId, repository.baseCommit);
        }

        return repository;
      }
    : undefined;
  let activeJobId: string | undefined;
  const trackClaim: typeof fetch = async (input, init) => {
    const response = await fetcher(input, init);
    const requestUrl = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    if (response.ok && new URL(requestUrl).pathname.endsWith("/claim")) {
      try {
        const body = (await response.clone().json()) as { lease?: { job?: { id?: unknown } } | null };
        const id = body.lease?.job?.id;
        if (typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
          activeJobId = id;
        } else {
          activeJobId = undefined;
        }
      } catch {
        activeJobId = undefined;
      }
    }
    return response;
  };
  let emptyClaims = 0;
  while (!options.signal.aborted) {
    let result: Awaited<ReturnType<typeof executeOneJob>>;
    let activeVerification: Promise<boolean> | undefined;
    activeJobId = undefined;
    const ready = options.readyProviders
      ? (Object.keys(config.runners).filter((name) =>
          options.readyProviders!().includes(name as AgentProvider),
        ) as AgentProvider[])
      : undefined;

    if (ready?.length === 0) {
      await wait(config.poll.maximumDelayMs, options.signal);
      continue;
    }

    try {
      result = await execute({
        ...(ready ? { supportedProviders: ready } : {}),
        apiUrl: config.apiUrl,
        credential,
        repositories,
        resolveRepository,
        runners,
        ...(options.writableDirectories?.length ? { extraWritableDirectories: options.writableDirectories } : {}),
        providerCredentials: providerAuth(),
        commitIdentity: config.commitIdentity,
        publish: { tokens: { ...options.publishTokens?.(), ...publishTokens() } },
        verify: ({ job, workspace, signal }) => {
          activeVerification = runVerifier(
            config,
            { job, workspace, signal },
            signal,
            options.startVerifier,
            credential,
            resolvedBaseCommits,
          );
          return activeVerification;
        },
        runCheck: (input) => runQualityCheck(config, input, options.startVerifier, credential),
        httpTimeoutMs: config.httpTimeoutMs,
        safetyMarginMs: config.safetyMarginMs,
        signal: options.signal,
        fetch: trackClaim,
      });
    } catch (error) {
      const expectedShutdown =
        options.signal.aborted &&
        error instanceof WorkerExecutionError &&
        (error.message === "Worker execution was cancelled" ||
          /^(?:claim|heartbeat|report) request cancelled$/.test(error.message));
      if (expectedShutdown) {
        try {
          await activeVerification;
        } catch (cleanupError) {
          const failure =
            cleanupError instanceof Error
              ? cleanupError
              : new WorkerBootstrapError("Verifier cleanup could not be confirmed");
          options.onError?.(failure, activeJobId);
          throw failure;
        }
        options.onShutdown?.(activeJobId);
        return;
      }
      options.onError?.(error instanceof Error ? error : new Error("Worker execution failed"), activeJobId);
      throw error;
    }
    if (result.status === "empty") {
      activeJobId = undefined;
      emptyClaims = Math.min(emptyClaims + 1, 16);
      const upper = Math.min(config.poll.maximumDelayMs, config.poll.minimumDelayMs * 2 ** (emptyClaims - 1));
      const sample = random();
      const fraction = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0;
      const jitter = Math.floor(fraction * Math.max(0, upper - config.poll.minimumDelayMs));
      await wait(config.poll.minimumDelayMs + jitter, options.signal);
      options.onResult?.("empty");
    } else {
      emptyClaims = 0;
      activeJobId = result.jobId;
      options.onResult?.(result.status, result.jobId);
      activeJobId = undefined;
    }
  }
}

export async function runWorkerFromConfigFile(
  configPath: string,
  options: Parameters<typeof runWorker>[1],
): Promise<void> {
  const config = await readWorkerBootstrapConfig(configPath);
  return runWorker(config, options);
}
