import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { unsafeConfigKeys } from "../delivery/publish.ts";
import { runGit } from "../workspaces/local.ts";

// Places where a person's own tools keep logins. An agent's HOME must contain none of them.
const ambientCredentialPaths = [
  ".ssh",
  ".aws",
  ".azure",
  ".config/gcloud",
  ".config/gh",
  ".config/glab-cli",
  ".gitconfig",
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".docker/config.json",
  ".kube",
  ".gnupg",
  ".config/git/credentials",
] as const;

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }

    throw error;
  }
}

/**
 * An agent or verifier HOME must be its own empty-of-logins directory: not the account's real home, and free of
 * the files other tools use to remember credentials. Returns plain-language problems; empty means isolated.
 */
export async function homeProblems(
  label: string,
  home: string,
  realHomes: readonly string[] = [homedir(), process.env.HOME ?? ""],
): Promise<string[]> {
  let resolved: string;

  try {
    resolved = await realpath(home);

    if (!(await lstat(resolved)).isDirectory()) {
      return [`${label} HOME ${home} is not a directory.`];
    }
  } catch {
    return [`${label} HOME ${home} does not exist. Create it first; the worker does not.`];
  }

  const problems: string[] = [];
  const reals = await Promise.all(realHomes.filter(Boolean).map((path) => realpath(path).catch(() => path)));

  if (reals.includes(resolved)) {
    problems.push(`${label} HOME is the account's real home directory. Use a separate, empty directory.`);
  }

  for (const path of ambientCredentialPaths) {
    if (await exists(join(resolved, path))) {
      problems.push(`${label} HOME contains ${path}, which holds a login. Remove it or use a clean directory.`);
    }
  }

  return problems;
}

const credentialedRemote = /^remote\..+\.(?:url|pushurl)$/i;

/**
 * Names of settings in a repository's own Git config that carry credentials or could redirect a push.
 * `listing` is the output of `git config --list -z`. Values are never returned.
 */
export function repositoryConfigProblems(listing: string): string[] {
  const keys = unsafeConfigKeys(listing);

  for (const entry of listing.split("\0").filter(Boolean)) {
    const newline = entry.indexOf("\n");
    const key = newline === -1 ? entry : entry.slice(0, newline);
    const value = newline === -1 ? "" : entry.slice(newline + 1);

    if (
      credentialedRemote.test(key) &&
      /^(?:https?:\/\/[^/@\s]+@|[a-z][a-z0-9+.-]*:\/\/[^/@\s:]+:[^/@\s]*@)/i.test(value) &&
      !keys.includes(key)
    ) {
      keys.push(key);
    }
  }

  return keys;
}

/** Reads a repository's shared config, which every worktree and every agent can write. */
export async function readRepositoryConfigProblems(repositoryPath: string): Promise<string[]> {
  const listing = await runGit(repositoryPath, ["config", "--local", "--list", "-z"]);

  return repositoryConfigProblems(listing);
}
