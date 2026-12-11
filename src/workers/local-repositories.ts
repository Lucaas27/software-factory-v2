import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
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
};
export type Git = (args: string[], cwd: string | undefined, env: Record<string, string>) => Promise<string>;

const defaultGit: Git = async (args, cwd, env) => {
  const { stdout } = await run("git", args, {
    cwd,
    env: env as NodeJS.ProcessEnv,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 10 * 60 * 1000,
  });

  return stdout;
};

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
      await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
      const hooksPath = await installCommitHooks(workspaceRoot);
      const token = (typeof options.tokens === "function" ? options.tokens() : options.tokens)?.[target.provider];
      const env: Record<string, string> = {
        ...options.gitEnvironment,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        ...(token ? { GIT_ASKPASS: join(hooksPath, "askpass"), FACTORY_PUSH_TOKEN: token } : {}),
      };

      const hint = `FACTORY_${target.provider.toUpperCase()}_PUBLISH_TOKEN`;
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
        throw new Error(
          `Could not ${cloned ? "update" : "download"} ${target.owner}/${target.name}. ` +
            `Check the name and your network. ` +
            (target.provider === "github"
              ? `For a private repository, sign out and sign in with GitHub again (or set ${hint}).`
              : `For a private repository, add a publish token in Settings › Tokens (or set ${hint}).`),
        );
      }

      const baseCommit = (
        await git(
          ["rev-parse", "--verify", `refs/remotes/origin/${target.defaultBranch}^{commit}`],
          repositoryPath,
          env,
        )
      ).trim();

      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommit)) {
        throw new Error(`The branch ${target.defaultBranch} was not found in ${target.owner}/${target.name}.`);
      }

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
): Promise<PreparedRepository> {
  const repositoryPath = join(root, "repositories", "new-project");
  const workspaceRoot = join(root, "workspaces", "new-project");
  const env = { ...gitEnvironment, GIT_CONFIG_NOSYSTEM: "1" };
  await mkdir(repositoryPath, { recursive: true, mode: 0o700 });
  await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
  const hooksPath = await installCommitHooks(workspaceRoot);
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
