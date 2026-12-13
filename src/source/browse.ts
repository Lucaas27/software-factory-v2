import { execFile } from "node:child_process";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { asAgent, inAgentDirectory } from "../agents/agent-user.ts";

// Read-only view of a repository the local worker has cloned: its default branch and the job branches. Only Git
// plumbing that never runs hooks or helpers is used, with the repository's own config switched off where it could.

const run = promisify(execFile);
const segment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const maxFileBytes = 512 * 1024;
const maxEntries = 2_000;
const maxBranches = 200;

export type SourceTarget = { provider: "github" | "bitbucket"; owner: string; name: string; defaultBranch: string };
export type SourceBranch = { name: string; ref: string; commit: string; kind: "default" | "job" | "remote" };
export type SourceEntry = {
  name: string;
  path: string;
  type: "dir" | "file" | "link" | "submodule";
  size: number | null;
};
export type SourceView =
  | { available: false; reason: string }
  | {
      available: true;
      branches: SourceBranch[];
      branch: string;
      path: string;
      entries?: SourceEntry[];
      file?: { path: string; size: number; binary: boolean; tooLarge: boolean; text: string | null };
    };

export class SourcePathError extends Error {}

type Git = (args: string[], cwd: string) => Promise<Buffer>;

let emptyHome: Promise<string> | undefined;

const defaultGit: Git = async (args, cwd) => {
  emptyHome ??= mkdtemp(join(tmpdir(), "factory-source-home-"));
  const full = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", ...args];
  const agent = inAgentDirectory(cwd);
  const command = agent ? asAgent("git", full, undefined, cwd) : { executable: "git", args: full };
  const { stdout } = await run(command.executable, command.args, {
    cwd,
    encoding: "buffer",
    maxBuffer: maxFileBytes * 4 + 1024 * 1024,
    timeout: 15_000,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      // The agent user cannot look into the factory's own temporary folders.
      HOME: agent ? "/nonexistent" : await emptyHome,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_OPTIONAL_LOCKS: "0",
    } as unknown as NodeJS.ProcessEnv,
  });

  return stdout;
};

/** A path inside the repository: no leading slash, no "." or ".." parts, no control characters. */
export function cleanPath(value: string | null): string {
  const path = (value ?? "").replace(/\/+$/, "");

  if (!path) {
    return "";
  }

  if (
    path.length > 1_000 ||
    path.startsWith("/") ||
    /[\u0000-\u001f\\]/.test(path) ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new SourcePathError("That path is not valid");
  }

  return path;
}

export function sourceBrowser(options: { root: string | null; git?: Git }) {
  const git = options.git ?? defaultGit;

  async function checkout(target: SourceTarget): Promise<string | null> {
    if (!options.root || !segment.test(target.owner) || !segment.test(target.name)) {
      return null;
    }

    const path = join(options.root, "repositories", target.provider, target.owner, target.name);

    try {
      return (await stat(join(path, ".git"))).isDirectory() ? path : null;
    } catch {
      return null;
    }
  }

  async function branches(path: string, target: SourceTarget): Promise<SourceBranch[]> {
    const output = (
      await git(
        [
          "for-each-ref",
          "--format=%(refname)%00%(objectname)",
          `--count=${maxBranches * 2}`,
          "--sort=-committerdate",
          "refs/heads/",
          "refs/remotes/origin/",
        ],
        path,
      )
    ).toString("utf8");
    const found: SourceBranch[] = [];

    for (const line of output.split("\n")) {
      const [ref, commit] = line.split("\0");

      if (!ref || !commit || !/^[0-9a-f]{40,64}$/.test(commit)) {
        continue;
      }

      if (ref === `refs/remotes/origin/${target.defaultBranch}`) {
        found.unshift({ name: target.defaultBranch, ref, commit, kind: "default" });
      } else if (ref.startsWith("refs/heads/") && ref !== `refs/heads/${target.defaultBranch}`) {
        found.push({ name: ref.slice("refs/heads/".length), ref, commit, kind: "job" });
      } else if (ref.startsWith("refs/remotes/origin/") && ref !== "refs/remotes/origin/HEAD") {
        found.push({ name: `origin/${ref.slice("refs/remotes/origin/".length)}`, ref, commit, kind: "remote" });
      }
    }

    const defaults = found.filter((branch) => branch.kind === "default");
    const rest = found
      .filter((branch) => branch.kind !== "default")
      .sort((left, right) => (left.kind === right.kind ? 0 : left.kind === "job" ? -1 : 1));

    return [...defaults, ...rest].slice(0, maxBranches);
  }

  function parseTree(output: Buffer): SourceEntry[] {
    const entries: SourceEntry[] = [];

    for (const record of output.toString("utf8").split("\0")) {
      const match = /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40,64}) +(-|\d+)\t(.+)$/s.exec(record);

      if (!match) {
        continue;
      }

      // Git prints each path from the repository root.
      const [, mode, kind, , size, reported] = match;
      entries.push({
        name: reported.slice(reported.lastIndexOf("/") + 1),
        path: reported,
        type: kind === "tree" ? "dir" : kind === "commit" ? "submodule" : mode === "120000" ? "link" : "file",
        size: size === "-" ? null : Number(size),
      });

      if (entries.length >= maxEntries) {
        break;
      }
    }

    return entries.sort(
      (left, right) =>
        (left.type === "dir" ? 0 : 1) - (right.type === "dir" ? 0 : 1) || left.name.localeCompare(right.name),
    );
  }

  return {
    async view(target: SourceTarget, input: { branch?: string | null; path?: string | null }): Promise<SourceView> {
      if (!options.root) {
        return { available: false, reason: "Browsing source needs the worker on this machine (local mode)." };
      }

      const path = await checkout(target);

      if (!path) {
        return {
          available: false,
          reason: "The worker has not downloaded this repository yet. It does when it runs the first job for it.",
        };
      }

      const list = await branches(path, target);
      const chosen = input.branch ? list.find((branch) => branch.name === input.branch) : list[0];

      if (!chosen) {
        if (input.branch) {
          throw new SourcePathError("That branch is not on this machine");
        }

        return { available: false, reason: "No branches were found in the downloaded repository." };
      }

      const inside = cleanPath(input.path ?? "");
      const base = { available: true as const, branches: list, branch: chosen.name, path: inside };

      if (!inside) {
        return { ...base, entries: parseTree(await git(["ls-tree", "-z", "--long", chosen.commit], path)) };
      }

      // Ask for the parent folder, so the commit's own tree decides what the path is.
      const slash = inside.lastIndexOf("/");
      const parent = slash < 0 ? "" : inside.slice(0, slash);
      const listing = parseTree(
        await git(["ls-tree", "-z", "--long", chosen.commit, "--", parent ? `${parent}/` : "."], path),
      );
      const entry = listing.find((item) => item.path === inside);

      if (!entry) {
        throw new SourcePathError("That file or folder is not on this branch");
      }

      if (entry.type === "dir") {
        return {
          ...base,
          entries: parseTree(await git(["ls-tree", "-z", "--long", chosen.commit, "--", `${inside}/`], path)),
        };
      }

      if (entry.type !== "file" || entry.size === null) {
        return { ...base, file: { path: inside, size: entry.size ?? 0, binary: true, tooLarge: false, text: null } };
      }

      if (entry.size > maxFileBytes) {
        return { ...base, file: { path: inside, size: entry.size, binary: false, tooLarge: true, text: null } };
      }

      const blob = await git(["cat-file", "blob", `${chosen.commit}:${inside}`], path);
      const binary = blob.subarray(0, 8_000).includes(0);

      return {
        ...base,
        file: { path: inside, size: entry.size, binary, tooLarge: false, text: binary ? null : blob.toString("utf8") },
      };
    },
  };
}
