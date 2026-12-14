import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { asAgent, inAgentDirectory, makeAgentDirectories } from "../agents/agent-user.ts";
import { installCommitHooks } from "../delivery/commit-hook.ts";

const run = promisify(execFile);
const segment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const branch = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const hosts = { github: "github.com", bitbucket: "bitbucket.org" } as const;

export type RepositoryTarget = { provider: "github" | "bitbucket"; owner: string; name: string; defaultBranch: string };
export type PreparedRepository = {
  repositoryPath: string;
  workspaceRoot: string;
  baseCommit: string;
  hooksPath: string;
  mirrorPath?: string;
  // The branches kept from this repository's earlier jobs.
  keptPath?: string;
};
export type Git = (args: string[], cwd: string | undefined, env: Record<string, string>) => Promise<string>;

const defaultGit: Git = async (args, cwd, env) => {
  const agent = cwd !== undefined && inAgentDirectory(cwd);

  if (agent && env.FACTORY_PUSH_TOKEN) {
    throw new Error("A publishing token cannot be used in a folder agents can change");
  }

  const command = agent ? asAgent("git", args, env as unknown as NodeJS.ProcessEnv, cwd) : { executable: "git", args };
  const { stdout } = await run(command.executable, command.args, {
    cwd,
    env: env as NodeJS.ProcessEnv,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 10 * 60 * 1000,
  });

  return stdout;
};

function unavailable(target: RepositoryTarget, action: "download" | "update"): Error {
  return new Error(
    `Could not ${action} ${target.owner}/${target.name}. Check the name and your network. ` +
      (target.provider === "github"
        ? "For a private repository, sign out and sign in with GitHub again."
        : "For a private repository, add a publish token in Settings › Tokens."),
  );
}

/**
 * Finds a checkout for a repository the server registered, cloning it on first use and fetching before every job
 * so the job starts from the newest commit of the default branch. Everything comes from the server's description of
 * the repository, checked against a strict pattern; nothing a job says is used as a path or a URL.
 */
export function localRepositories(options: {
  reposDir: string;
  workspacesDir: string;
  // Git's environment: PATH and a clean HOME so a personal Git config is never read.
  gitEnvironment: Record<string, string>;
  // Only for private repositories; reaches Git through an askpass helper, never an argument or URL.
  // Read for each clone or fetch, so a token added in Settings is used without a restart.
  tokens?: Partial<Record<"github" | "bitbucket", string>> | (() => Partial<Record<"github" | "bitbucket", string>>);
  git?: Git;
  // When agents run as their own user: where the factory keeps copies only it can change. Tokens are used only there,
  // and each agent checkout is filled from its copy.
  mirrorsDir?: string;
  // Where the commit hook and the token prompt go. It must not be writable by agents. Default: the workspace folder.
  hooksDir?: string;
  // Where each job's branch is kept after its folder is wiped.
  keptDir?: string;
}) {
  const git = options.git ?? defaultGit;
  const queues = new Map<string, Promise<unknown>>();

  // One preparation at a time per repository, so two jobs never clone or fetch into the same folder together.
  function serial<T>(key: string, task: () => Promise<T>): Promise<T> {
    const next = (queues.get(key) ?? Promise.resolve()).then(task, task);
    queues.set(
      key,
      next.catch(() => {}),
    );

    return next;
  }

  /** Downloads into the factory's copy with the token, then fills the agent's checkout from that copy. */
  async function throughMirror(
    target: RepositoryTarget,
    url: string,
    mirrorPath: string,
    repositoryPath: string,
    env: Record<string, string>,
  ): Promise<string> {
    const { GIT_ASKPASS: _askpass, FACTORY_PUSH_TOKEN: _token, ...plain } = env;
    const agentEnv = { ...plain, GIT_CONFIG_GLOBAL: process.env.FACTORY_AGENT_GITCONFIG ?? "/dev/null" };
    const heads = "+refs/heads/*:refs/heads/*";
    const exists = (cwd: string, gitEnv: Record<string, string>) =>
      git(["rev-parse", "--git-dir"], cwd, gitEnv).then(
        () => true,
        () => false,
      );

    try {
      if (await exists(mirrorPath, env)) {
        await git(["fetch", "--quiet", "--prune", "--no-tags", "origin", heads], mirrorPath, env);
      } else {
        await mkdir(dirname(mirrorPath), { recursive: true, mode: 0o755 });
        await git(["clone", "--quiet", "--bare", "--no-tags", "--", url, mirrorPath], dirname(mirrorPath), env);
      }
    } catch {
      throw unavailable(target, "download");
    }

    try {
      if (!(await exists(repositoryPath, agentEnv))) {
        await makeAgentDirectories(dirname(repositoryPath));
        await git(
          ["clone", "--quiet", "--no-tags", "--no-hardlinks", "--", mirrorPath, repositoryPath],
          dirname(repositoryPath),
          agentEnv,
        );
        await git(["remote", "set-url", "origin", url], repositoryPath, agentEnv);
      }

      await git(
        ["fetch", "--quiet", "--prune", "--no-tags", mirrorPath, "+refs/heads/*:refs/remotes/origin/*"],
        repositoryPath,
        agentEnv,
      );
    } catch {
      throw unavailable(target, "update");
    }

    // Read from the factory's copy: an earlier job could have moved a branch in the checkout.
    return commitOf(mirrorPath, `refs/heads/${target.defaultBranch}`, env, target);
  }

  async function commitOf(path: string, ref: string, env: Record<string, string>, target: RepositoryTarget) {
    const commit = (await git(["rev-parse", "--verify", `${ref}^{commit}`], path, env).catch(() => "")).trim();

    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
      throw new Error(`The branch ${target.defaultBranch} was not found in ${target.owner}/${target.name}.`);
    }

    return commit;
  }

  return async function resolve(target: RepositoryTarget | null): Promise<PreparedRepository | undefined> {
    if (!target) {
      return undefined;
    }

    if (
      !(target.provider in hosts) ||
      !segment.test(target.owner) ||
      !segment.test(target.name) ||
      !branch.test(target.defaultBranch) ||
      target.defaultBranch.includes("..")
    ) {
      throw new Error("The repository's name or branch is not safe to check out");
    }

    const repositoryPath = join(options.reposDir, target.provider, target.owner, target.name);
    const workspaceRoot = join(options.workspacesDir, target.provider, target.owner, target.name);
    const url = `https://${hosts[target.provider]}/${target.owner}/${target.name}.git`;

    return serial(repositoryPath, async () => {
      await makeAgentDirectories(workspaceRoot);
      const hooksPath = await installCommitHooks(options.hooksDir ?? workspaceRoot);
      const token = (typeof options.tokens === "function" ? options.tokens() : options.tokens)?.[target.provider];
      const env: Record<string, string> = {
        ...options.gitEnvironment,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        ...(token ? { GIT_ASKPASS: join(hooksPath, "askpass"), FACTORY_PUSH_TOKEN: token } : {}),
      };

      if (options.mirrorsDir) {
        const mirrorPath = join(options.mirrorsDir, target.provider, target.owner, `${target.name}.git`);
        const baseCommit = await throughMirror(target, url, mirrorPath, repositoryPath, env);
        const keptPath = options.keptDir
          ? join(options.keptDir, target.provider, target.owner, `${target.name}.git`)
          : undefined;

        return { repositoryPath, workspaceRoot, baseCommit, hooksPath, mirrorPath, ...(keptPath ? { keptPath } : {}) };
      }

      let cloned = true;

      try {
        await git(["-C", repositoryPath, "rev-parse", "--git-dir"], undefined, env);
      } catch {
        cloned = false;
      }

      try {
        if (cloned) {
          await git(["fetch", "--quiet", "--prune", "--no-tags", "origin"], repositoryPath, env);
        } else {
          await mkdir(join(options.reposDir, target.provider, target.owner), { recursive: true, mode: 0o700 });
          await git(["clone", "--quiet", "--no-tags", "--", url, repositoryPath], undefined, env);
        }
      } catch {
        throw unavailable(target, cloned ? "update" : "download");
      }

      const baseCommit = await commitOf(repositoryPath, `refs/remotes/origin/${target.defaultBranch}`, env, target);

      return { repositoryPath, workspaceRoot, baseCommit, hooksPath };
    });
  };
}

/**
 * The empty repository a new project's planner works in: there is nothing to read yet, but a job needs a checkout.
 * It has no remote, so nothing made here can leave this machine.
 */
export async function scratchRepository(
  root: string,
  gitEnvironment: Record<string, string>,
  git: Git = defaultGit,
  hooksDir?: string,
): Promise<PreparedRepository> {
  const repositoryPath = join(root, "repositories", "new-project");
  const workspaceRoot = join(root, "workspaces", "new-project");
  const env = { ...gitEnvironment, GIT_CONFIG_NOSYSTEM: "1" };
  await makeAgentDirectories(repositoryPath, workspaceRoot);
  const hooksPath = await installCommitHooks(hooksDir ?? workspaceRoot);
  const head = () => git(["rev-parse", "--verify", "HEAD^{commit}"], repositoryPath, env).then((out) => out.trim());
  let baseCommit = await head().catch(() => "");

  if (!baseCommit) {
    await git(["init", "--quiet", "-b", "main"], repositoryPath, env);
    await git(
      [
        "-c",
        "user.name=Software Factory",
        "-c",
        "user.email=factory@localhost",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "chore: start",
      ],
      repositoryPath,
      env,
    );
    baseCommit = await head();
  }

  return { repositoryPath, workspaceRoot, baseCommit, hooksPath };
}
