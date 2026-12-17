// Agents, and everything that touches files they can edit, run as a user of their own. The factory's user keeps the
// database, the keys and the copies it pushes from, none of which the agent user can open.
//
// Set FACTORY_AGENT_USER (a user this one may `sudo` to) and FACTORY_AGENT_DIR (the folder that user owns). Without
// them, as in local mode, everything runs as the current user and these helpers act on files directly.
import { type ChildProcess, execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { slotsDirectory, slotUserOf } from "./slots.ts";

const sudo = "/usr/bin/sudo";
// For the small file commands below: nothing of the factory's environment is passed on.
const plainEnvironment = { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv;

export function agentUser(): string | undefined {
  return process.env.FACTORY_AGENT_USER || undefined;
}

export function agentDirectory(): string | undefined {
  return agentUser() ? process.env.FACTORY_AGENT_DIR || undefined : undefined;
}

export function inAgentDirectory(path: string): boolean {
  return [agentDirectory(), slotsDirectory()].some((root) => {
    if (!root) {
      return false;
    }

    const difference = relative(resolve(root), resolve(path));

    return difference === "" || (!isAbsolute(difference) && difference !== ".." && !difference.startsWith(`..${sep}`));
  });
}

/** Who works with what is at `path`: the slot's user inside a slot, the agent user anywhere else. */
export function agentUserFor(path?: string): string | undefined {
  return (path ? slotUserOf(path) : undefined) ?? agentUser();
}

/**
 * The command that runs `executable` as the user that owns `cwd`, or else the one that owns the environment's HOME.
 * The environment given to the process is passed through, so it must be one built for the agent, never the factory's
 * own.
 */
export function asAgent(
  executable: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  cwd?: string,
): { executable: string; args: string[] } {
  const user = agentUserFor(cwd ?? env?.HOME);

  if (!user) {
    return { executable, args: [...args] };
  }

  // The loader drops TMPDIR when a program gains another user's rights, so it is set again on the far side.
  const restored = env?.TMPDIR ? ["/usr/bin/env", `TMPDIR=${env.TMPDIR}`] : [];

  return { executable: sudo, args: ["-n", "-u", user, "--", ...restored, executable, ...args] };
}

/** Runs a small file command as the user that owns `path`. */
export function runAgentCommand(
  path: string | undefined,
  command: string,
  args: string[],
  input?: Buffer | string,
  timeout = 30_000,
) {
  const run = asAgent(command, args, undefined, path);
  const maxBuffer = 16 * 1024 * 1024;

  return new Promise<Buffer>((done, fail) => {
    const child = execFile(
      run.executable,
      run.args,
      { env: plainEnvironment, encoding: "buffer", maxBuffer, timeout },
      (error, stdout) => (error ? fail(error) : done(stdout)),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

/** Stops every agent process in a group. The factory's user may not signal another user's processes itself. */
export async function killAgentGroup(pid: number, path?: string): Promise<void> {
  if (agentUser()) {
    // Fails when nothing is left to stop.
    await runAgentCommand(path, "/bin/sh", ["-c", `kill -s KILL -- -${Math.trunc(pid)}`]).catch(() => {});
  }
}

/** Stops a process started with `detached: true`, and what it started. */
export function killAgentChild(child: ChildProcess): void {
  if (agentUser() && child.pid) {
    void killAgentGroup(child.pid).finally(() => child.kill("SIGKILL"));
  } else {
    child.kill("SIGKILL");
  }
}

/**
 * A file in the agent's folder, or undefined when it is missing or larger than `maxBytes`. It is read with the agent's
 * rights, so a link to a file of the factory's gives nothing.
 */
export async function readAgentBytes(path: string, maxBytes: number): Promise<Buffer | undefined> {
  if (inAgentDirectory(path)) {
    const bytes = await runAgentCommand(path, "/usr/bin/head", ["-c", String(maxBytes + 1), "--", path]).catch(
      () => undefined,
    );

    return bytes && bytes.length <= maxBytes ? bytes : undefined;
  }

  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
      const info = await handle.stat();

      return info.isFile() && info.size <= maxBytes ? await handle.readFile() : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/** `exclusive` fails when the file is already there, and leaves it readable like any file of a checkout. */
export async function writeAgentFile(
  path: string,
  content: string | Buffer,
  { exclusive = false } = {},
): Promise<void> {
  if (inAgentDirectory(path)) {
    const script = exclusive ? 'umask 022; set -C; cat > "$1"' : 'umask 077; cat > "$1"';
    await runAgentCommand(path, "/bin/sh", ["-c", script, "sh", path], content);
  } else {
    await writeFile(path, content, { mode: exclusive ? 0o644 : 0o600, flag: exclusive ? "wx" : "w" });
  }
}

/** Makes folders others may look into, so the factory can find the agent's files without being able to change them. */
export async function makeAgentDirectories(...paths: string[]): Promise<void> {
  const own = paths.filter(inAgentDirectory);

  for (const [, theirs] of Map.groupBy(own, (path) => agentUserFor(path))) {
    await runAgentCommand(theirs[0], "/bin/sh", ["-c", 'umask 022; mkdir -p -- "$@"', "sh", ...theirs]);
  }

  for (const path of paths.filter((path) => !inAgentDirectory(path))) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
}

export async function removeAgentPath(path: string): Promise<void> {
  if (inAgentDirectory(path)) {
    await runAgentCommand(path, "/bin/rm", ["-rf", "--", path]).catch(() => {});
  } else {
    await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}

/** Whether anything is at this path. An agent tool may keep a folder private, so it is asked with the agent's rights. */
export async function agentPathExists(path: string): Promise<boolean> {
  if (inAgentDirectory(path)) {
    return runAgentCommand(path, "/bin/sh", ["-c", '[ -e "$1" ] || [ -L "$1" ]', "sh", path]).then(
      () => true,
      () => false,
    );
  }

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

/** The names of the plain files directly in a folder. */
export async function listAgentFiles(directory: string): Promise<string[]> {
  if (inAgentDirectory(directory)) {
    const output = await runAgentCommand(directory, "/usr/bin/find", [
      "-H",
      directory,
      "-mindepth",
      "1",
      "-maxdepth",
      "1",
      "-type",
      "f",
      "-printf",
      "%f\\0",
    ]).catch(() => Buffer.alloc(0));

    return output.toString("utf8").split("\0").filter(Boolean);
  }

  return (await readdir(directory, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}
