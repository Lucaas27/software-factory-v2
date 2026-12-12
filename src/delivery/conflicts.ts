// Bringing the default branch into a pull request's branch so an agent can resolve the conflicts. The result is an
// ordinary merge commit on top of the branch, so pushing it never rewrites what is already there.

import { join } from "node:path";
import { readAgentBytes } from "../agents/agent-user.ts";
import { type LocalWorkspace, runGit } from "../workspaces/local.ts";

const maxConflictBytes = 10 * 1024 * 1024;

type Identity = { name: string; email: string } | undefined;

export type MergeStart = { files: string[] } | { unsupported: string };

function environment(identity: Identity): Record<string, string> {
  const { name, email } = identity ?? { name: "Software Factory", email: "factory@localhost" };

  return { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email };
}

async function succeeds(workspace: LocalWorkspace, args: string[]): Promise<boolean> {
  return runGit(workspace.path, args).then(
    () => true,
    () => false,
  );
}

/**
 * Starts merging `base` and leaves the merge open. Files Git cannot mark (binary, or changed on one side and deleted
 * on the other) are refused, because committing them would silently keep one side.
 */
export async function startMerge(workspace: LocalWorkspace, base: string, identity: Identity): Promise<MergeStart> {
  try {
    await runGit(workspace.path, ["merge", "--no-commit", "--no-ff", base], { env: environment(identity) });
  } catch (error) {
    // Git also "fails" when it stops on conflicts. Anything else leaves no merge behind.
    if (!(await succeeds(workspace, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]))) {
      throw error;
    }
  }

  const stages = new Map<string, Set<string>>();

  for (const entry of (await runGit(workspace.path, ["ls-files", "-u", "-z"])).split("\0").filter(Boolean)) {
    const [meta, path] = entry.split("\t");
    const found = stages.get(path) ?? new Set<string>();
    found.add(meta.split(" ")[2]);
    stages.set(path, found);
  }

  const files = [...stages.keys()];
  const unmarkable: string[] = [];

  for (const file of files) {
    const both = stages.get(file)!.has("2") && stages.get(file)!.has("3");

    const content = both ? await readAgentBytes(join(workspace.path, file), maxConflictBytes) : undefined;

    if (!content || content.includes(0)) {
      unmarkable.push(file);
    }
  }

  return unmarkable.length
    ? {
        unsupported: `These conflicts need a person: ${unmarkable.slice(0, 5).join(", ")} (binary, renamed or deleted).`,
      }
    : { files };
}

/** Commits the resolved merge. Returns why it could not, or null when `base` is now part of the branch. */
export async function finishMerge(
  workspace: LocalWorkspace,
  base: string,
  files: readonly string[],
  defaultBranch: string,
  identity: Identity,
): Promise<string | null> {
  // Checked whether or not the merge is still open: an agent may have committed it itself, markers and all.
  const marked: string[] = [];

  for (const file of files) {
    const text = String((await readAgentBytes(join(workspace.path, file), maxConflictBytes)) ?? "");

    if (/^(<{7}|>{7})( |$)/m.test(text)) {
      marked.push(file);
    }
  }

  if (marked.length) {
    return `The conflicts in ${marked.slice(0, 5).join(", ")} were not resolved.`;
  }

  if (await succeeds(workspace, ["rev-parse", "--verify", "-q", "MERGE_HEAD"])) {
    await runGit(workspace.path, ["add", "-A"]);
    await runGit(workspace.path, ["commit", "-q", "-m", `chore: merge ${defaultBranch} and resolve conflicts`], {
      env: environment(identity),
    });
  }

  return (await succeeds(workspace, ["merge-base", "--is-ancestor", base, "HEAD"]))
    ? null
    : `The merge of ${defaultBranch} was undone, so the conflicts remain.`;
}
