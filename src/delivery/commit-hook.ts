import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const hookScript = fileURLToPath(new URL("./commit-msg-hook.ts", import.meta.url));

function quote(value: string): string {
  if (/[\0\r\n']/.test(value)) {
    throw new Error("Hook paths cannot contain quotes or control characters");
  }

  return `'${value}'`;
}

/**
 * Writes a `commit-msg` hook into `<parent>/.factory-hooks` and returns that directory, to be used as
 * `core.hooksPath` for agent processes. The directory is rewritten on every start.
 */
export async function installCommitHooks(parent: string): Promise<string> {
  const directory = join(parent, ".factory-hooks");
  const file = join(directory, "commit-msg");

  await mkdir(directory, { recursive: true, mode: 0o755 });
  await writeFile(file, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(hookScript)} "$1"\n`, { mode: 0o755 });
  await chmod(file, 0o755);
  await installAskpass(directory);

  return directory;
}

/** Git environment that applies the hook and an optional author identity, without any config file. */
export function agentGitEnvironment(
  hooksPath: string | undefined,
  identity: { name: string; email: string } | undefined,
): Record<string, string> {
  const entries: Array<[string, string]> = [];

  if (hooksPath) {
    entries.push(["core.hooksPath", hooksPath]);
  }

  const env: Record<string, string> = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(entries.length),
  };

  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });

  if (identity) {
    env.GIT_AUTHOR_NAME = identity.name;
    env.GIT_COMMITTER_NAME = identity.name;
    env.GIT_AUTHOR_EMAIL = identity.email;
    env.GIT_COMMITTER_EMAIL = identity.email;
  }

  return env;
}

/**
 * Writes a Git askpass helper next to the hooks. It prints the token from the environment of the one
 * `git push` that needs it, so the token never appears in arguments or in any file.
 */
export async function installAskpass(directory: string): Promise<string> {
  const file = join(directory, "askpass");

  await mkdir(directory, { recursive: true, mode: 0o755 });
  await writeFile(file, "#!/bin/sh\nprintf '%s\\n' \"$FACTORY_PUSH_TOKEN\"\n", { mode: 0o755 });
  await chmod(file, 0o755);

  return file;
}
