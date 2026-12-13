import { execFile } from "node:child_process";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { devNull } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { asAgent, inAgentDirectory, makeAgentDirectories } from "../agents/agent-user.ts";

const execFileAsync = promisify(execFile);
const gitNullPath = process.platform === "win32" ? "NUL" : devNull;

export type LocalWorkspaceConfiguration = {
  repositoryPath: string;
  workspaceRoot: string;
};

export type CreateWorkspaceRequest = {
  jobId: string;
  branch: string;
  commit: string;
};

export type LocalWorkspace = {
  path: string;
  branch: string;
  commit: string;
};

function gitEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: "production" };
  for (const name of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"]) {
    if (process.env[name] !== undefined) {
      env[name] = process.env[name];
    }
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = gitNullPath;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  Object.assign(env, extra);
  return env;
}

export type GitOptions = {
  maxBuffer?: number;
  // Extra environment for this one command, such as an author identity or a credential prompt helper.
  env?: Record<string, string>;
  timeoutMs?: number;
};

/** Runs git without hooks, system or global config. Failures never include command output. */
export async function runGit(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  // Git runs what a repository's own settings name, so in a folder agents can change it runs as the agent user.
  const agent = inAgentDirectory(cwd);

  if (agent && options.env?.FACTORY_PUSH_TOKEN) {
    throw new Error("A publishing token cannot be used in a folder agents can change");
  }

  const env = gitEnvironment(options.env);

  if (agent) {
    env.GIT_CONFIG_GLOBAL = process.env.FACTORY_AGENT_GITCONFIG ?? gitNullPath;
  }

  const full = ["-c", `core.hooksPath=${gitNullPath}`, ...args];
  const run = agent ? asAgent("git", full, env, cwd) : { executable: "git", args: full };

  try {
    const result = await execFileAsync(run.executable, run.args, {
      cwd,
      env,
      encoding: "utf8",
      shell: false,
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: options.maxBuffer ?? 1024 * 1024,
      windowsHide: true,
    });
    return result.stdout.replace(/\r?\n$/, "");
  } catch (error) {
    // The cause holds what Git printed, for callers that show the reason.
    throw new Error(`Git ${args[0]} failed; any existing workspace or branch was preserved`, { cause: error });
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  return runGit(cwd, args);
}

async function directory(path: string, label: string): Promise<string> {
  if (typeof path !== "string" || !isAbsolute(path) || /[\0\r\n]/.test(path)) {
    throw new Error(`${label} must be an absolute path`);
  }
  const canonical = await realpath(path);
  if (!(await stat(canonical)).isDirectory()) {
    throw new Error(`${label} must be an existing directory`);
  }
  return canonical;
}

function contains(parent: string, child: string): boolean {
  const difference = relative(parent, child);
  return difference === "" || (!isAbsolute(difference) && difference !== ".." && !difference.startsWith(`..${sep}`));
}

function validateRequest(request: CreateWorkspaceRequest): void {
  if (
    typeof request.jobId !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(request.jobId) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(request.jobId)
  ) {
    throw new Error("Invalid job ID");
  }
  if (
    typeof request.branch !== "string" ||
    request.branch.length > 200 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(request.branch)
  ) {
    throw new Error("Invalid branch name");
  }
  if (typeof request.commit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(request.commit)) {
    throw new Error("Commit must be a full lowercase Git object ID");
  }
}

export async function createLocalWorkspace(
  config: LocalWorkspaceConfiguration,
  request: CreateWorkspaceRequest,
): Promise<LocalWorkspace> {
  validateRequest(request);
  const repository = await directory(config.repositoryPath, "Repository path");
  const root = await directory(config.workspaceRoot, "Workspace root");

  const topLevel = await directory(await git(repository, ["rev-parse", "--show-toplevel"]), "Git top level");
  if (relative(repository, topLevel) !== "") {
    throw new Error("Repository path must be the Git worktree root");
  }
  const commonDirectory = await directory(
    resolve(repository, await git(repository, ["rev-parse", "--git-common-dir"])),
    "Git common directory",
  );
  if (
    contains(repository, root) ||
    contains(root, repository) ||
    contains(commonDirectory, root) ||
    contains(root, commonDirectory)
  ) {
    throw new Error("Workspace root must be separate from the repository and Git metadata");
  }

  await git(repository, ["check-ref-format", `refs/heads/${request.branch}`]);
  const objectFormat = await git(repository, ["rev-parse", "--show-object-format"]);
  const expectedLength = objectFormat === "sha1" ? 40 : objectFormat === "sha256" ? 64 : 0;
  if (request.commit.length !== expectedLength) {
    throw new Error("Commit ID does not match the repository object format");
  }
  if ((await git(repository, ["cat-file", "-t", request.commit])) !== "commit") {
    throw new Error("Object is not a commit");
  }

  const workspace = join(root, request.jobId);
  try {
    await lstat(workspace);
    throw new Error("Workspace path already exists");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  if (inAgentDirectory(workspace)) {
    await makeAgentDirectories(workspace);
  } else {
    await mkdir(workspace);
  }

  await git(repository, ["worktree", "add", "-b", request.branch, "--", workspace, request.commit]);

  return { path: workspace, branch: request.branch, commit: request.commit };
}

export type WorkspaceCommit = { sha: string; message: string };

/** Commits on the workspace branch that are not in the base commit, oldest first. */
/** True when the agent left neither commits nor uncommitted changes. */
export async function isWorkspaceUnchanged(workspace: LocalWorkspace): Promise<boolean> {
  if ((await listWorkspaceCommits(workspace)).length) {
    return false;
  }

  return !(await git(workspace.path, ["status", "--porcelain"])).trim();
}

/** `exclude` leaves out commits reachable from it too, such as another branch that was merged in. */
export async function listWorkspaceCommits(workspace: LocalWorkspace, exclude?: string): Promise<WorkspaceCommit[]> {
  const output = await git(workspace.path, [
    "log",
    "--reverse",
    "--format=%H%x1f%B%x1e",
    `${workspace.commit}..HEAD`,
    ...(exclude ? [`^${exclude}`] : []),
  ]);

  return output
    .split("\x1e")
    .map((entry) => entry.replace(/^\n/, ""))
    .filter((entry) => entry.trim())
    .map((entry) => {
      const [sha, ...message] = entry.split("\x1f");

      return { sha: sha.trim(), message: message.join("\x1f").trimEnd() };
    });
}
