import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { startAgent, type AgentProvider, type AgentRun, type RunnerConfiguration } from "../agents/runner.ts";
import type { Job } from "../jobs/model.ts";
import { createLocalWorkspace, type LocalWorkspace } from "../workspaces/local.ts";

type Clock = {
  now(): number;
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
};

type Repository = {
  repositoryPath: string;
  workspaceRoot: string;
  baseCommit: string;
};
type RunnerOptions = Omit<RunnerConfiguration, "cwd" | "provider" | "env"> & {
  env: Record<string, string>;
};
type Runner = (
  config: RunnerConfiguration,
  prompt: string,
  signal: AbortSignal,
) => Promise<AgentRun>;

export type WorkerExecutionOptions = {
  apiUrl: string;
  credential: string;
  repositories: ReadonlyMap<string, Repository>;
  runner?: RunnerOptions;
  runners?: Partial<Record<AgentProvider, RunnerOptions>>;
  supportedProviders?: readonly AgentProvider[];
  providerCredentials?: Partial<Record<AgentProvider, Record<string, string>>>;
  verify: (input: { job: Job; workspace: LocalWorkspace; signal: AbortSignal }) => Promise<boolean>;
  signal?: AbortSignal;
  httpTimeoutMs?: number;
  safetyMarginMs?: number;
  fetch?: typeof fetch;
  clock?: Clock;
  // An injected runner must prevent launch after abort and provide verified process-tree stop.
  start?: Runner;
  createWorkspace?: typeof createLocalWorkspace;
  platform?: NodeJS.Platform;
};

const uuid = z.string().uuid();
const jobSchema = z.object({
  id: uuid,
  repositoryId: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  provider: z.enum(["claude", "codex", "copilot"]),
  workerId: z.string().nullable(),
  state: z.literal("claimed"),
  version: z.number().int(),
  createdAt: z.string(),
});
const claimSchema = z.object({
  lease: z.object({
    attemptId: uuid,
    generation: z.number().int().positive().safe(),
    expiresAt: z.number().int().safe(),
    job: jobSchema,
  }).nullable(),
  serverNow: z.number().int().safe(),
});
const heartbeatSchema = z.object({
  expiresAt: z.number().int().safe(),
  serverNow: z.number().int().safe(),
});
const safePlatforms = new Set(["linux", "darwin", "freebsd", "openbsd", "netbsd", "sunos", "aix"]);
const allowedEnvironment = new Set([
  "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TERM", "NO_COLOR", "TZ",
]);
const providerVariables: Record<AgentProvider, ReadonlySet<string>> = {
  claude: new Set(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]),
  codex: new Set(["OPENAI_API_KEY", "CODEX_API_KEY"]),
  copilot: new Set(["COPILOT_GITHUB_TOKEN"]),
};
const defaultClock: Clock = {
  now: () => performance.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (timer) => clearTimeout(timer),
};

export class WorkerExecutionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkerExecutionError";
  }
}

/**
 * Runs at most one claim. Workspaces and branches are intentionally retained for review.
 * The verifier is trusted worker-side code and must stop its own work when aborted.
 * The operator must supply an isolated HOME and narrowly scoped provider credentials;
 * neither the runner nor a worktree is a sandbox against hostile code or network access.
 * A generic runner requires an explicit supportedProviders list; keyed runners define
 * the default claim subset. A supplied list may narrow the configured providers.
 */
export async function executeOneJob(options: WorkerExecutionOptions): Promise<
  { status: "empty" } | { status: "ready" | "failed"; jobId: string; workspace: LocalWorkspace }
> {
  if (typeof options.verify !== "function") {
    throw new WorkerExecutionError("An explicit verifier is required");
  }
  if (options.signal?.aborted) {
    throw new WorkerExecutionError("Worker execution was cancelled");
  }
  if (!safePlatforms.has(options.platform ?? process.platform)) {
    throw new WorkerExecutionError("Safe process-tree supervision is unavailable on this platform");
  }

  const url = new URL(options.apiUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new WorkerExecutionError("Worker API URL must be an HTTPS origin without credentials or query");
  }
  if (!/^worker_[A-Za-z0-9_-]{43}$/.test(options.credential)) {
    throw new WorkerExecutionError("Invalid worker credential");
  }

  const httpTimeout = options.httpTimeoutMs ?? 5_000;
  const margin = options.safetyMarginMs ?? 1_000;
  if (!Number.isSafeInteger(httpTimeout) || httpTimeout < 1 || httpTimeout > 2_147_483_647 ||
      !Number.isSafeInteger(margin) || margin < 1 || margin > 2_147_483_647) {
    throw new WorkerExecutionError("Invalid timeout or lease safety margin");
  }

  function prepareRunner(runner: RunnerOptions): Omit<RunnerOptions, "env"> & { env: NodeJS.ProcessEnv } {
    if (!runner || typeof runner.executable !== "string" || !runner.env ||
        [runner.executable, ...(runner.executableArguments ?? [])]
          .some((value) => typeof value !== "string" || value.includes(options.credential))) {
      throw new WorkerExecutionError("Invalid agent command or worker credential in command");
    }

    const env: NodeJS.ProcessEnv = { NODE_ENV: "production" };
    for (const [key, value] of Object.entries(runner.env)) {
      if (!allowedEnvironment.has(key) || typeof value !== "string" || value.includes(options.credential)) {
        throw new WorkerExecutionError("Agent environment contains a disallowed variable or credential");
      }
      if (key === "HOME" && (!isAbsolute(value) || /[\0\r\n]/.test(value))) {
        throw new WorkerExecutionError("Agent HOME must be an absolute isolated directory");
      }
      env[key] = value;
    }

    return { ...runner, env };
  }

  const defaultRunner = options.runner && prepareRunner(options.runner);
  const runners = new Map<AgentProvider, ReturnType<typeof prepareRunner>>();

  for (const [provider, runner] of Object.entries(options.runners ?? {})) {
    if (!Object.hasOwn(providerVariables, provider)) {
      throw new WorkerExecutionError("Invalid runner provider");
    }

    runners.set(provider as AgentProvider, prepareRunner(runner));
  }

  if (!defaultRunner && !runners.size) {
    throw new WorkerExecutionError("A runner configuration is required");
  }

  const providerList = options.supportedProviders ?? [...runners.keys()];
  if (!Array.isArray(providerList) || providerList.length < 1 || providerList.length > 3 ||
      new Set(providerList).size !== providerList.length ||
      providerList.some((provider) => !Object.hasOwn(providerVariables, provider) ||
        (!runners.has(provider) && !defaultRunner))) {
    throw new WorkerExecutionError("A nonempty supported provider list with configured runners is required");
  }
  const supportedProviders = [...providerList];

  for (const [provider, entries] of Object.entries(options.providerCredentials ?? {})) {
    if (!Object.hasOwn(providerVariables, provider) || !entries || typeof entries !== "object") {
      throw new WorkerExecutionError("Invalid provider credential configuration");
    }
    for (const [key, value] of Object.entries(entries)) {
      if (!providerVariables[provider as AgentProvider].has(key) || typeof value !== "string" ||
          !value || value.includes(options.credential) || /[\0\r\n]/.test(value)) {
        throw new WorkerExecutionError("Invalid or unscoped provider credential");
      }
    }
  }

  const clock = options.clock ?? defaultClock;
  const fetcher = options.fetch ?? fetch;
  const base = `${url.origin}/api/v1/workers/`;
  async function post(action: string, body: unknown, limit = httpTimeout): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => {
        controller.abort();
        reject(new WorkerExecutionError(`${action} request cancelled`));
      };
      options.signal?.addEventListener("abort", cancel, { once: true });
      if (options.signal?.aborted) {
        cancel();
      }
    });
    const timeout = new Promise<never>((_, reject) => {
      timer = clock.setTimeout(() => {
        controller.abort();
        reject(new WorkerExecutionError(`${action} request timed out`));
      }, Math.max(1, Math.min(httpTimeout, limit)));
    });
    try {
      return await Promise.race([
        (async () => {
          if (controller.signal.aborted) {
            throw new WorkerExecutionError(`${action} request cancelled`);
          }

          const response = await fetcher(`${base}${action}`, {
            method: "POST",
            redirect: "error",
            signal: controller.signal,
            headers: {
              authorization: `Bearer ${options.credential}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          });

          if (!response.ok) {
            throw new WorkerExecutionError(`${action} request failed (${response.status})`);
          }

          return await response.json() as unknown;
        })(),
        timeout,
        cancelled,
      ]);
    } finally {
      clock.clearTimeout(timer!);
      controller.abort();
      options.signal?.removeEventListener("abort", cancel);
    }
  }

  const started = clock.now();
  const claim = claimSchema.parse(await post("claim", { requestId: randomUUID(), providers: supportedProviders }));

  if (!claim.lease) {
    return { status: "empty" };
  }

  const lease = claim.lease;
  const reference = { attemptId: lease.attemptId, generation: lease.generation };
  const controller = new AbortController();
  let deadline = 0;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: Promise<void> | undefined;
  let terminal = false;
  let lostError: Error | undefined;
  let activeRun: AgentRun | undefined;
  let stopPromise: Promise<void> | undefined;
  let starting: Promise<AgentRun> | undefined;
  let runFinished = false;
  let verifying: Promise<boolean> | undefined;
  let verificationFinished = false;
  let rejectLost!: (error: Error) => void;
  const lost = new Promise<never>((_, reject) => {
    rejectLost = reject;
  });
  // The rejection is also consumed when loss occurs between guarded operations.
  void lost.catch(() => {});
  const stop = () => {
    if (activeRun && !stopPromise) {
      const run = activeRun;
      stopPromise = Promise.resolve().then(() => run.stop());
      void stopPromise.catch(() => {});
    }
  };
  const lose = (error: Error) => {
    if (lostError) {
      return;
    }

    lostError = error;
    rejectLost(error);
    controller.abort();
    stop();
  };
  const guard = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, lost]);
  const shutdown = () => lose(new WorkerExecutionError("Worker execution was cancelled"));
  options.signal?.addEventListener("abort", shutdown, { once: true });
  if (options.signal?.aborted) {
    shutdown();
  }

  function updateDeadline(requestStart: number, expiresAt: number, serverNow: number) {
    const duration = expiresAt - serverNow;
    const next = requestStart + duration - margin;
    if (!Number.isSafeInteger(duration) || duration <= margin || duration > 300_000 ||
        !Number.isFinite(next) || next <= clock.now()) {
      throw new WorkerExecutionError("Lease has no safe remaining lifetime");
    }
    deadline = next;
    if (deadlineTimer) {
      clock.clearTimeout(deadlineTimer);
    }
    deadlineTimer = clock.setTimeout(
      () => lose(new WorkerExecutionError("Lease safety deadline reached")),
      next - clock.now(),
    );
  }

  function scheduleHeartbeat() {
    if (terminal || lostError) {
      return;
    }

    heartbeatTimer = clock.setTimeout(() => {
      heartbeat = (async () => {
        const requestStart = clock.now();
        try {
          if (requestStart >= deadline) {
            throw new WorkerExecutionError("Lease safety deadline reached");
          }
          const response = heartbeatSchema.parse(await post("heartbeat", reference, deadline - requestStart));
          if (lostError || clock.now() >= deadline) {
            throw new WorkerExecutionError("Heartbeat arrived after lease deadline");
          }
          updateDeadline(requestStart, response.expiresAt, response.serverNow);
        } catch (error) {
          lose(new WorkerExecutionError("Lease heartbeat failed or was ambiguous", { cause: error }));
        }
      })().finally(() => {
        heartbeat = undefined;
        scheduleHeartbeat();
      });
    }, Math.max(1, Math.floor((deadline - clock.now()) / 3)));
  }

  async function report(state: "working" | "verifying" | "ready" | "failed") {
    if (lostError || clock.now() >= deadline) {
      lose(new WorkerExecutionError("Lease safety deadline reached"));
      throw lostError;
    }
    try {
      const response = await guard(post("report", { ...reference, state }, deadline - clock.now()));
      z.object({ job: z.object({ id: z.literal(lease.job.id), state: z.literal(state) }) }).parse(response);
      if (lostError || clock.now() >= deadline) {
        throw new WorkerExecutionError("Report arrived after lease deadline");
      }
    } catch (error) {
      lose(new WorkerExecutionError(`Report ${state} failed or was ambiguous`, { cause: error }));
      throw lostError;
    }
  }

  async function finish(state: "ready" | "failed") {
    terminal = true;
    if (heartbeatTimer) {
      clock.clearTimeout(heartbeatTimer);
    }
    if (heartbeat) {
      await guard(heartbeat);
    }

    await report(state);
  }

  try {
    updateDeadline(started, lease.expiresAt, claim.serverNow);
    if (lostError) {
      throw lostError;
    }
    scheduleHeartbeat();
    let workspace: LocalWorkspace;
    try {
      if (!supportedProviders.includes(lease.job.provider)) {
        throw new WorkerExecutionError("Claim returned an unsupported job provider");
      }

      const repository = options.repositories.get(lease.job.repositoryId);
      if (!repository) {
        throw new WorkerExecutionError("No trusted repository mapping for job");
      }
      const selectedRunner = runners.get(lease.job.provider) ?? defaultRunner;
      if (!selectedRunner) {
        throw new WorkerExecutionError("No runner configured for job provider");
      }
      const name = `${lease.job.id}-${lease.generation}`;
      workspace = await guard((options.createWorkspace ?? createLocalWorkspace)(
        { repositoryPath: repository.repositoryPath, workspaceRoot: repository.workspaceRoot },
        { jobId: name, branch: `jobs/${name}`, commit: repository.baseCommit },
      ));
      await report("working");
      if (`${lease.job.title}\n${lease.job.description}`.includes(options.credential)) {
        throw new WorkerExecutionError("Job prompt contains the worker credential");
      }
      const config: RunnerConfiguration = {
        ...selectedRunner,
        env: { ...selectedRunner.env, ...options.providerCredentials?.[lease.job.provider] },
        cwd: workspace.path,
        provider: lease.job.provider,
      };
      const start = options.start ?? ((config, prompt, signal) => startAgent(config, prompt, undefined, signal));
      starting = Promise.resolve().then(() => {
        if (lostError || clock.now() >= deadline) {
          lose(new WorkerExecutionError("Lease safety deadline reached before agent startup"));
          throw lostError;
        }

        return start(
          config,
          `Work only in this workspace. Do not push or merge changes.\n\n${lease.job.title}\n\n${lease.job.description}`,
          controller.signal,
        );
      });
      // If startup races with loss, the runner must honor the signal before launching.
      void starting.then((run) => {
        activeRun = run;
        if (lostError) {
          stop();
        }
      }, () => {});
      let run: AgentRun;
      try {
        run = await guard(starting);
      } catch (error) {
        if (!lostError) {
          lose(new WorkerExecutionError("Agent startup failed; process cleanup must be confirmed", { cause: error }));
        }
        throw lostError ?? error;
      }
      activeRun = run;
      try {
        await guard(run.completion);
      } catch (error) {
        if (!lostError) {
          try {
            stop();
            await guard(stopPromise!);
            runFinished = true;
            activeRun = undefined;
          } catch (stopError) {
            lose(new WorkerExecutionError("Agent process-tree termination could not be verified", {
              cause: stopError,
            }));
          }
        }
        throw error;
      }
      runFinished = true;
      activeRun = undefined;
      await report("verifying");
      verifying = Promise.resolve().then(() => {
        if (lostError || clock.now() >= deadline) {
          lose(new WorkerExecutionError("Lease safety deadline reached before verification"));
          throw lostError;
        }

        return options.verify({ job: lease.job as Job, workspace, signal: controller.signal });
      });
      let verified: boolean;
      try {
        verified = await guard(verifying);
      } catch (error) {
        if (!lostError) {
          lose(new WorkerExecutionError("Verifier failed; process cleanup must be confirmed", { cause: error }));
        }
        throw lostError ?? error;
      }
      verificationFinished = true;
      if (typeof verified !== "boolean") {
        throw new WorkerExecutionError("Verifier returned an invalid result");
      }
      await finish(verified ? "ready" : "failed");
      return { status: verified ? "ready" : "failed", jobId: lease.job.id, workspace };
    } catch (error) {
      if (!lostError) {
        await finish("failed");
      }
      throw lostError ?? error;
    }
  } finally {
    options.signal?.removeEventListener("abort", shutdown);
    if (deadlineTimer) {
      clock.clearTimeout(deadlineTimer);
    }
    if (heartbeatTimer) {
      clock.clearTimeout(heartbeatTimer);
    }
    if (lostError) {
      controller.abort();
      if (verifying && !verificationFinished) {
        try {
          await verifying;
        } catch (error) {
          throw new WorkerExecutionError("Lease lost during verification; verifier cleanup must be confirmed", {
            cause: error,
          });
        }
      }
      if (starting && !activeRun && !runFinished) {
        try {
          activeRun = await starting;
        } catch (error) {
          throw new WorkerExecutionError("Lease lost during startup; process cleanup must be confirmed", {
            cause: error,
          });
        }
      }
      stop();
      if (stopPromise) {
        try {
          await stopPromise;
        } catch (error) {
          throw new WorkerExecutionError("Lease lost and process-tree stop could not be verified", { cause: error });
        }
      }
    }
  }
}
