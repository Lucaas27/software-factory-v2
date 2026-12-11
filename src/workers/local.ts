import { constants } from "node:fs";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentProvider } from "../agents/runner.ts";
import { WorkerCredentialStore } from "./credentials.ts";
import { localRepositories } from "./local-repositories.ts";
import { runWorker, type WorkerBootstrapConfig } from "./bootstrap.ts";

const providers = ["claude", "codex", "copilot"] as const satisfies readonly AgentProvider[];
const agentVariables: Record<AgentProvider, readonly string[]> = {
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  copilot: ["COPILOT_GITHUB_TOKEN"],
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
  log: (message: string) => void;
  environment?: NodeJS.ProcessEnv;
}): Promise<void> {
  const environment = options.environment ?? process.env;
  const path = environment.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const root = join(options.dataDir, "worker");
  const homes = Object.fromEntries(
    [...providers, "verifier", "git"].map((name) => [name, join(root, "home", name)]),
  ) as Record<string, string>;

  for (const directory of [...Object.values(homes), join(root, "tmp"), join(root, "repositories"), join(root, "workspaces")]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }

  const credentialFile = join(root, "worker.credential");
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

  const runners: WorkerBootstrapConfig["runners"] = {};
  const missing: string[] = [];

  for (const provider of providers) {
    const executable = await findExecutable(provider, path);
    const hasLogin = agentVariables[provider].some((name) => Boolean(environment[name]));

    if (executable && hasLogin) {
      runners[provider] = {
        executable,
        args: [],
        home: homes[provider],
        timeoutMs: 30 * 60 * 1000,
        maxOutputBytes: 10 * 1024 * 1024,
      };
    } else if (provider !== "copilot") {
      missing.push(!executable ? `${provider} is not installed` : `${provider} has no login (${agentVariables[provider][0]})`);
    }
  }

  if (!Object.keys(runners).length) {
    options.log(`No agent is ready, so jobs will fail until one is: ${missing.join("; ")}.`);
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
    ...(environment.FACTORY_COMMIT_NAME && environment.FACTORY_COMMIT_EMAIL
      ? { commitIdentity: { name: environment.FACTORY_COMMIT_NAME, email: environment.FACTORY_COMMIT_EMAIL } }
      : {}),
  };
  const resolveTarget = localRepositories({
    reposDir: join(root, "repositories"),
    workspacesDir: join(root, "workspaces"),
    gitEnvironment: { PATH: path, HOME: homes.git },
    tokens: {
      ...(environment.FACTORY_GITHUB_PUBLISH_TOKEN ? { github: environment.FACTORY_GITHUB_PUBLISH_TOKEN } : {}),
      ...(environment.FACTORY_BITBUCKET_PUBLISH_TOKEN ? { bitbucket: environment.FACTORY_BITBUCKET_PUBLISH_TOKEN } : {}),
    },
  });

  await runWorker(config, {
    signal: options.signal,
    resolveRepository: (target) => resolveTarget(target),
    onResult(status, jobId) {
      if (status !== "empty") {
        options.log(`Job ${jobId} finished: ${status}.`);
      }
    },
    onError(error, jobId) {
      options.log(`${jobId ? `Job ${jobId}` : "Worker"} failed: ${error.message.slice(0, 300)}`);
    },
  });
}
