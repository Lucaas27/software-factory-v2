import { execFile, spawn } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDirectory, agentUser, asAgent, makeAgentDirectories } from "../agents/agent-user.ts";
import { readCodexLimits } from "../agents/codex-limits.ts";
import { listClaudeModels, listCodexModels, listCopilotModels } from "../agents/models.ts";
import type { AgentProvider } from "../agents/runner.ts";
import { AgentSignIns } from "../agents/sign-in.ts";
import { leadSlot, slotPaths } from "../agents/slots.ts";
import { NEW_PROJECT_ID } from "../goals/new-project.ts";
import { parseSecretKey } from "../secrets/crypto.ts";
import { AgentModelStore } from "../storage/agent-models.ts";
import { LimitStore } from "../storage/limits.ts";
import { SettingsStore } from "../storage/settings.ts";
import { TokenStore } from "../storage/tokens.ts";
import { loginDirectory, runWorker, type WorkerBootstrapConfig } from "./bootstrap.ts";
import { WorkerCredentialStore } from "./credentials.ts";
import { runLanes } from "./lanes.ts";
import { localRepositories, scratchRepository } from "./local-repositories.ts";
import { cleanSlot, prepareSlot } from "./slot.ts";
import { flutterDirectory, workFolders } from "./slot-folders.ts";

const providers = ["claude", "codex", "copilot"] as const satisfies readonly AgentProvider[];
/** Folders from FACTORY_AGENT_WRITABLE_DIRS (absolute paths separated by colons) that exist. */
export function writableDirectories(value: string | undefined, log: (message: string) => void): string[] {
  return (value ?? "")
    .split(":")
    .filter(Boolean)
    .filter((path) => {
      const usable = isAbsolute(path) && !/[\0\r\n]/.test(path) && existsSync(path);

      if (!usable) {
        log(`Ignored ${path} in FACTORY_AGENT_WRITABLE_DIRS: it is not an existing absolute path.`);
      }

      return usable;
    });
}

// The variable each agent reads the token saved in Settings from.
const tokenVariables: Record<AgentProvider, string> = {
  claude: "CLAUDE_CODE_OAUTH_TOKEN",
  codex: "CODEX_API_KEY",
  copilot: "COPILOT_GITHUB_TOKEN",
};
const verifyScript = fileURLToPath(new URL("../../scripts/local-verify.mjs", import.meta.url));

async function findExecutable(name: string, path: string): Promise<string | undefined> {
  for (const directory of path.split(delimiter).filter(Boolean)) {
    const candidate = join(directory, name);

    try {
      await access(candidate, constants.X_OK);

      return candidate;
    } catch {
      // Try the next folder.
    }
  }

  return undefined;
}

// Commands that sign an agent CLI in and report whether it is signed in (exit code 0 means yes).
const loginCommands: Partial<Record<AgentProvider, { login: string[]; status: string[] }>> = {
  claude: { login: ["setup-token"], status: ["auth", "status"] },
  codex: { login: ["login"], status: ["login", "status"] },
};

export function localAgentHome(dataDir: string, provider: AgentProvider): string {
  return join(agentDirectory() ?? join(dataDir, "worker"), "home", provider);
}

// The environment an agent CLI sees for this machine's worker: its own HOME and sign-in folder, and nothing else.
export function agentEnvironment(provider: AgentProvider, home: string, path: string): Record<string, string> {
  const login = loginDirectory(provider, home);

  return { PATH: path, HOME: home, ...(login ? { [login.name]: login.path } : {}) };
}

async function signedIn(provider: AgentProvider, executable: string, home: string, path: string): Promise<boolean> {
  const command = loginCommands[provider];

  if (provider !== "claude") {
    return (
      await new AgentSignIns({ homes: dirname(home), path: dirname(executable) + delimiter + path }).status(provider)
    ).signedIn;
  }

  if (!command) {
    return false;
  }

  const env = agentEnvironment(provider, home, path) as NodeJS.ProcessEnv;

  return new Promise((resolve) => {
    const run = asAgent(executable, command.status, env);
    execFile(run.executable, run.args, { env, timeout: 20_000 }, (error) => {
      resolve(!error);
    });
  });
}

function runInteractive(executable: string, args: string[], env: Record<string, string | undefined>): Promise<number> {
  return new Promise((resolve, reject) => {
    const run = asAgent(executable, args, env as NodeJS.ProcessEnv);
    const child = spawn(run.executable, run.args, { env: env as NodeJS.ProcessEnv, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/**
 * Signs an agent in for the factory, in the browser.
 *
 * Claude: runs `claude setup-token` as you (it saves nothing itself), then asks you to paste the token it prints. The
 * token is sealed into the factory's database and given only to Claude, as CLAUDE_CODE_OAUTH_TOKEN. A folder login
 * does not work for Claude on macOS, where it keeps logins in the Keychain of the real home folder.
 *
 * Codex: runs `codex login` with the worker's own HOME and CODEX_HOME, so the login file lands in the factory's
 * folder for Codex, apart from your own.
 */
export async function signInLocalAgent(options: {
  dataDir: string;
  databasePath: string;
  secretKey?: Buffer;
  provider: string;
  environment?: Record<string, string | undefined>;
  ask?: (question: string) => Promise<string>;
}): Promise<number> {
  const provider = options.provider as AgentProvider;
  const command = Object.hasOwn(loginCommands, provider) ? loginCommands[provider] : undefined;

  if (!command) {
    throw new Error(`Sign-in works for ${Object.keys(loginCommands).join(" and ")}, not "${options.provider}".`);
  }

  const path = options.environment?.PATH ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const executable = await findExecutable(provider, path);

  if (!executable) {
    throw new Error(`${provider} is not installed, or not on PATH.`);
  }

  if (provider === "claude") {
    // As the agent user it must not get the factory's environment.
    const environment = agentUser()
      ? {
          ...agentEnvironment(provider, localAgentHome(options.dataDir, provider), path),
          ...(options.environment?.TERM ? { TERM: options.environment.TERM } : {}),
        }
      : (options.environment ?? process.env);
    const code = await runInteractive(executable, ["setup-token"], environment);

    if (code !== 0) {
      return code;
    }

    const ask = options.ask ?? askLine;
    const token = (await ask("Paste the token printed above (it starts with sk-ant-): ")).trim();
    const store = new TokenStore(options.databasePath, { secretKey: options.secretKey });

    try {
      store.set("claude_oauth", token);
    } finally {
      store.close();
    }

    return 0;
  }

  const home = localAgentHome(options.dataDir, provider);
  const login = loginDirectory(provider, home);
  await makeAgentDirectories(home, ...(login ? [login.path] : []));

  return runInteractive(executable, command.login, {
    ...agentEnvironment(provider, home, path),
    ...(options.environment?.TERM ? { TERM: options.environment.TERM } : {}),
    ...(options.environment?.LANG ? { LANG: options.environment.LANG } : {}),
  });
}

async function askLine(question: string): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const reader = createInterface({ input: process.stdin, output: process.stdout });

  try {
    return await reader.question(question);
  } finally {
    reader.close();
  }
}

/**
 * Registers a worker for this machine without a token or an enrolment step, then runs it. The control plane's
 * database is opened directly, which is only possible because both run here. Repositories are downloaded when the
 * first job for them is claimed.
 */
export async function runLocalWorker(options: {
  dataDir: string;
  databasePath: string;
  apiUrl: string;
  signal: AbortSignal;
  /** Stop taking jobs, let the running ones finish, then return. The signal still stops them at once. */
  drain?: AbortSignal;
  log: (message: string) => void;
  environment?: NodeJS.ProcessEnv;
  // How often to check again for a sign-in (no agent yet), or for a higher "jobs at once" setting.
  recheckMs?: number;
}): Promise<void> {
  const environment = options.environment ?? process.env;
  const path = environment.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  // The factory's own files stay here. What agents work in is apart, and theirs, when they have their own user.
  const own = join(options.dataDir, "worker");
  const root = agentDirectory() ?? own;
  const homes = Object.fromEntries(
    [...providers, "verifier", "git"].map((name) => [name, join(root, "home", name)]),
  ) as Record<string, string>;
  const directories = [
    ...Object.values(homes),
    ...providers.flatMap((provider) => loginDirectory(provider, homes[provider])?.path ?? []),
    join(root, "tmp"),
    join(root, "repositories"),
    join(root, "workspaces"),
  ];

  await makeAgentDirectories(...directories);
  await mkdir(own, { recursive: true, mode: 0o700 });
  const credentialFile = join(own, "worker.credential");
  const store = new WorkerCredentialStore(options.databasePath);

  try {
    let current: string | undefined;

    try {
      current = (await readFile(credentialFile, "utf8")).trim();
    } catch {
      current = undefined;
    }

    if (!current || !store.authenticate(current)) {
      // First start, or the database was replaced: register this machine as a worker for every agent.
      const { token } = store.issueEnrollment({ name: "This machine", providers: [...providers] });
      const { credential } = store.redeemEnrollment(token);
      await writeFile(credentialFile, `${credential}\n`, { mode: 0o600 });
      await chmod(credentialFile, 0o600);
      options.log("Registered this machine as a worker.");
    }
  } finally {
    store.close();
  }

  // Tokens entered in Settings (or provided by the GitHub sign-in), read again for every job.
  const tokenStore = new TokenStore(options.databasePath, {
    secretKey: parseSecretKey(environment.FACTORY_SECRET_KEY),
  });
  const runners: WorkerBootstrapConfig["runners"] = {};
  const missing: string[] = [];
  const savedTokens = { claude: "claude_oauth", codex: "codex_api_key", copilot: "copilot_token" } as const;
  const ready = async (provider: AgentProvider, executable: string | undefined): Promise<boolean> =>
    tokenStore.read(savedTokens[provider]) !== undefined ||
    (executable !== undefined && (await signedIn(provider, executable, homes[provider], path)));

  const readyNow = new Set<AgentProvider>();

  for (const provider of providers) {
    const executable = await findExecutable(provider, path);
    const hasLogin = await ready(provider, executable);

    if (executable && hasLogin) {
      readyNow.add(provider);
    } else {
      missing.push(
        !executable ? `${provider} is not installed` : `${provider} is not signed in (sign in on the Settings page)`,
      );
    }

    if (executable) {
      // Configured whether or not it is signed in yet, so signing in later needs no restart.
      runners[provider] = {
        executable,
        args: [],
        home: homes[provider],
        timeoutMs: 30 * 60 * 1000,
        maxOutputBytes: 10 * 1024 * 1024,
      };
    }
  }

  if (!readyNow.size) {
    // The dashboard still works. The worker waits, and starts by itself once an agent is signed in.
    options.log(`No agent is ready yet, so jobs stay queued: ${missing.join("; ")}.`);

    // A drain stops the wait too: with no job running there is nothing to finish.
    const stop = options.drain ? AbortSignal.any([options.signal, options.drain]) : options.signal;

    try {
      while (!stop.aborted) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, options.recheckMs ?? 10_000);
          stop.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });

        for (const provider of providers) {
          const executable = await findExecutable(provider, path);

          if (!stop.aborted && executable && (await ready(provider, executable))) {
            options.log(`${provider} is signed in now; starting the worker.`);

            return;
          }
        }
      }

      return;
    } finally {
      tokenStore.close();
    }
  } else if (missing.length) {
    options.log(`Agents not ready: ${missing.join("; ")}.`);
  }

  const config: WorkerBootstrapConfig = {
    apiUrl: options.apiUrl,
    credentialFile,
    poll: { minimumDelayMs: 1_000, maximumDelayMs: 5_000 },
    environment: { path, tempDirectory: join(root, "tmp") },
    // Repositories come from the server when a job is claimed, not from a list written here.
    repositories: [],
    runners,
    verification: {
      executable: process.execPath,
      args: [verifyScript, "{workspace}", "{baseCommit}"],
      home: homes.verifier,
      timeoutMs: 2 * 60 * 1000,
      maxOutputBytes: 1024 * 1024,
    },
    httpTimeoutMs: 15_000,
    safetyMarginMs: 1_000,
  };
  const tokens = () => {
    const github = tokenStore.read("github_publish");
    const bitbucket = tokenStore.read("bitbucket_publish");

    return { ...(github ? { github } : {}), ...(bitbucket ? { bitbucket } : {}) };
  };

  // What the CLIs are asked with when no job is running: their own sign-in and whatever token there is.
  const askingEnvironment = (provider: AgentProvider): NodeJS.ProcessEnv => {
    const token = tokenStore.read(savedTokens[provider]);

    return {
      ...agentEnvironment(provider, homes[provider], path),
      ...(token ? { [tokenVariables[provider]]: token } : {}),
    } as NodeJS.ProcessEnv;
  };
  const modelLists = { claude: listClaudeModels, codex: listCodexModels, copilot: listCopilotModels };
  // The lists the dashboard offers when creating a job. A failure keeps the previous list.
  const refreshModels = async (only?: AgentProvider) => {
    for (const provider of only ? [only] : (Object.keys(runners) as AgentProvider[])) {
      const runner = runners[provider];

      if (!runner) {
        continue;
      }

      try {
        const models = await modelLists[provider]({
          executable: runner.executable,
          cwd: join(root, "tmp"),
          env: askingEnvironment(provider),
        });

        if (models.length && !options.signal.aborted) {
          const store = new AgentModelStore(options.databasePath);

          try {
            store.set(provider, models);
          } finally {
            store.close();
          }
        }
      } catch (error) {
        options.log(`Could not list ${provider}'s models: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
      }
    }
  };
  // Signing in or out from Settings is picked up while the worker runs.
  const recheckAgents = async () => {
    for (const provider of Object.keys(runners) as AgentProvider[]) {
      if (await ready(provider, runners[provider]!.executable)) {
        // What a model list offers can depend on who is signed in.
        if (!readyNow.has(provider)) {
          void refreshModels(provider);
        }

        readyNow.add(provider);
      } else {
        readyNow.delete(provider);
      }
    }
  };
  const agentTimer = setInterval(() => void recheckAgents().catch(() => {}), options.recheckMs ?? 10_000);
  // Codex can be asked about its limits at any time. Claude and Copilot only say during a run.
  const refreshCodexLimits = async () => {
    const codex = runners.codex;

    if (!codex || !readyNow.has("codex")) {
      return;
    }

    try {
      const limits = await readCodexLimits({
        executable: codex.executable,
        cwd: join(root, "tmp"),
        env: askingEnvironment("codex"),
      });

      if (limits && !options.signal.aborted) {
        const store = new LimitStore(options.databasePath);

        try {
          store.record("codex", limits, { clear: true });
        } finally {
          store.close();
        }
      }
    } catch (error) {
      options.log(`Could not read Codex's limits: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
    }
  };
  void refreshCodexLimits();
  const limitTimer = setInterval(() => void refreshCodexLimits(), 5 * 60 * 1000);
  // Not awaited: a slow or silent CLI must not delay jobs.
  void refreshModels();
  const modelTimer = setInterval(() => void refreshModels(), 6 * 60 * 60 * 1000);

  const settings = new SettingsStore(options.databasePath);
  // One loop runs one job at a time; there is one loop for each job the settings allow at once.
  const runJobs = async (lane: number, kind?: "lead") => {
    const folders = workFolders({
      dataDir: options.dataDir,
      slot: lane,
      path,
      writable: environment.FACTORY_AGENT_WRITABLE_DIRS,
    });
    await makeAgentDirectories(...Object.values(folders.homes), folders.temp, folders.repositories, folders.workspaces);
    const resolveTarget = localRepositories({
      reposDir: folders.repositories,
      workspacesDir: folders.workspaces,
      gitEnvironment: { PATH: folders.path, HOME: folders.homes.git },
      tokens,
      ...(folders.mirrorsDir ? { mirrorsDir: folders.mirrorsDir, hooksDir: folders.hooksDir } : {}),
      // Only a slot is wiped between jobs; its branches are copied here first.
      ...(slotPaths(lane) ? { keptDir: join(dirname(slotPaths(lane)!.shared), "kept") } : {}),
    });
    const laneConfig: WorkerBootstrapConfig = {
      ...config,
      environment: { path: folders.path, tempDirectory: folders.temp },
      runners: Object.fromEntries(
        Object.entries(config.runners).map(([provider, runner]) => [
          provider,
          { ...runner, home: folders.homes[provider as AgentProvider] },
        ]),
      ),
      verification: { ...config.verification, home: folders.homes.verifier },
    };

    const slot = slotPaths(lane);
    // Checked against the image's folders: a slot's copy of Flutter is only there while it has a job.
    const writable = writableDirectories(environment.FACTORY_AGENT_WRITABLE_DIRS, options.log).map(folders.own);
    const spec = slot && {
      root: slot.root,
      homes: folders.homes,
      masterHomes: homes as Record<AgentProvider, string>,
      kept: join(dirname(slot.shared), "kept"),
      claim: join(dirname(slot.shared), "kept", "claims", `${slot.user}.json`),
      mirrors: join(slot.shared, "mirrors"),
      flutter: flutterDirectory,
    };

    // A worker that was stopped in the middle of a job left this slot as it was.
    if (spec) {
      await cleanSlot(spec);
      await prepareSlot(spec);
    }

    await runWorker(laneConfig, {
      ...(spec ? { slot: { claimed: (claim) => prepareSlot(spec, claim), finished: () => cleanSlot(spec) } } : {}),
      ...(kind ? { lane: kind } : {}),
      signal: options.signal,
      ...(options.drain ? { drain: options.drain } : {}),
      publishTokens: tokens,
      log: options.log,
      commitIdentity: () => settings.gitIdentity() ?? undefined,
      readyProviders: () => [...readyNow],
      writableDirectories: writable,
      ...(environment.FACTORY_GATEWAY_URL ? { gatewayUrl: environment.FACTORY_GATEWAY_URL.replace(/\/+$/, "") } : {}),
      ...(environment.FACTORY_PROXY_URL ? { proxyUrl: environment.FACTORY_PROXY_URL } : {}),
      agentCredentials: () => {
        const claude = tokenStore.read("claude_oauth");
        const codex = tokenStore.read("codex_api_key");
        const copilot = tokenStore.read("copilot_token");

        return {
          ...(claude ? { claude: { CLAUDE_CODE_OAUTH_TOKEN: claude } } : {}),
          ...(codex ? { codex: { CODEX_API_KEY: codex } } : {}),
          ...(copilot ? { copilot: { COPILOT_GITHUB_TOKEN: copilot } } : {}),
        };
      },
      resolveRepository: (target, repositoryId) =>
        repositoryId === NEW_PROJECT_ID
          ? scratchRepository(
              folders.root,
              { PATH: folders.path, HOME: folders.homes.git },
              undefined,
              folders.hooksDir,
            )
          : resolveTarget(target),
      onResult(status, jobId) {
        if (status !== "empty") {
          options.log(`Job ${jobId} finished: ${status}.`);
        }
      },
      onError(error, jobId) {
        options.log(`${jobId ? `Job ${jobId}` : "Worker"} failed: ${error.message.slice(0, 300)}`);
      },
    });
  };

  try {
    const lanes = {
      signal: options.drain ? AbortSignal.any([options.signal, options.drain]) : options.signal,
      recheckMs: options.recheckMs ?? 5_000,
      retryMs: 5_000,
      onError: (error: unknown) =>
        options.log(`Worker stopped: ${String((error as Error)?.message ?? error).slice(0, 300)}`),
    };
    await Promise.all([
      runLanes({ ...lanes, count: () => settings.get().maxConcurrent, run: (lane) => runJobs(lane) }),
      // The lead agent has a place of its own, so it never waits for a build.
      runLanes({ ...lanes, count: () => 1, run: () => runJobs(leadSlot, "lead") }),
    ]);
  } finally {
    clearInterval(modelTimer);
    clearInterval(limitTimer);
    clearInterval(agentTimer);
    settings.close();
    tokenStore.close();
  }
}
