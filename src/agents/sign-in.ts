import { type ChildProcess, execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
  agentUser,
  asAgent,
  killAgentChild,
  makeAgentDirectories,
  readAgentBytes,
  removeAgentPath,
  writeAgentFile,
} from "./agent-user.ts";

/**
 * Signs Codex and Copilot in from the dashboard. Each tool's own device sign-in is run with the factory's folder for
 * that agent; the person opens the link on any device and types the code. The tool receives and keeps the login: the
 * factory only passes on the link and code. Loaded by the worker as well, so keep it type-strip safe.
 */
export type SignInProvider = "codex" | "copilot";
export type PendingSignIn = { url: string; code: string; expiresAt: number };
export type SignInStatus = {
  installed: boolean;
  signedIn: boolean;
  pending: PendingSignIn | null;
  error: string | null;
};

export class SignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInError";
  }
}

const commands: Record<SignInProvider, { login: string[]; folder: string; variable: string }> = {
  codex: { login: ["login", "--device-auth"], folder: ".codex", variable: "CODEX_HOME" },
  copilot: { login: ["login", "--device-code"], folder: ".copilot", variable: "COPILOT_HOME" },
};
// Both codes last fifteen minutes.
const codeLifetimeMs = 15 * 60_000;
// Copilot has no command that reports whether it is signed in, so the factory notes a sign-in that succeeded.
const marker = ".factory-signed-in";

const plain = (text: string) => text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");

export function parseDevicePrompt(provider: SignInProvider, output: string): { url: string; code: string } | null {
  const text = plain(output);
  const url =
    provider === "codex"
      ? text.match(/https:\/\/auth\.openai\.com\/\S+/)?.[0]
      : text.match(/https:\/\/github\.com\/login\/device\b/)?.[0];
  const code = text.match(/(?:^\s+|\bcode )([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/m)?.[1];

  return url && code ? { url, code } : null;
}

type Attempt = { child: ChildProcess; pending: Promise<PendingSignIn>; shown: PendingSignIn | null };

export class AgentSignIns {
  private readonly homes: string;
  private readonly path: string;
  private readonly promptTimeoutMs: number;
  private readonly attempts = new Map<SignInProvider, Attempt>();
  private readonly errors = new Map<SignInProvider, string>();

  constructor(options: { homes: string; path: string; promptTimeoutMs?: number }) {
    this.homes = options.homes;
    this.path = options.path;
    this.promptTimeoutMs = options.promptTimeoutMs ?? 30_000;
  }

  async status(provider: SignInProvider): Promise<SignInStatus> {
    const executable = await this.executable(provider);

    return {
      installed: executable !== undefined,
      signedIn: executable !== undefined && (await this.signedIn(provider, executable)),
      pending: this.attempts.get(provider)?.shown ?? null,
      error: this.errors.get(provider) ?? null,
    };
  }

  /** Starts a sign-in and resolves with the link and code to show. One at a time for each agent. */
  async start(provider: SignInProvider): Promise<PendingSignIn> {
    const waiting = this.attempts.get(provider);

    if (waiting) {
      return waiting.pending;
    }

    const executable = await this.executable(provider);

    if (!executable) {
      throw new SignInError(`${provider} is not installed on the factory's machine`);
    }

    const env = await this.environment(provider);

    if (provider === "copilot") {
      // Without a keychain Copilot would ask where to keep the login, and nobody is there to answer.
      await this.mergeSettings(env.COPILOT_HOME, { storeTokenPlaintext: true });
    }

    this.errors.delete(provider);
    const started = this.attempts.get(provider);

    if (started) {
      return started.pending;
    }

    const run = asAgent(executable, commands[provider].login, env as NodeJS.ProcessEnv);
    const child = spawn(run.executable, run.args, {
      cwd: this.home(provider),
      env: env as NodeJS.ProcessEnv,
      detached: agentUser() !== undefined,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const attempt: Attempt = { child, shown: null, pending: undefined as unknown as Promise<PendingSignIn> };
    this.attempts.set(provider, attempt);
    attempt.pending = new Promise((resolve, reject) => {
      let output = "";
      let errors = "";
      const promptTimer = setTimeout(() => killAgentChild(child), this.promptTimeoutMs);
      const expiry = setTimeout(() => killAgentChild(child), codeLifetimeMs);
      const read = (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-8_000);
        const prompt = attempt.shown ? null : parseDevicePrompt(provider, output);

        if (prompt) {
          clearTimeout(promptTimer);
          attempt.shown = { ...prompt, expiresAt: Date.now() + codeLifetimeMs };
          resolve(attempt.shown);
        }
      };
      child.stdout!.on("data", read);
      child.stderr!.on("data", (chunk: Buffer) => {
        errors = (errors + chunk.toString("utf8")).slice(-2_000);
        read(chunk);
      });
      const finish = async (code: number | null) => {
        clearTimeout(promptTimer);
        clearTimeout(expiry);

        // A cancelled attempt was already removed, and its end is nobody's error.
        if (this.attempts.get(provider) !== attempt) {
          reject(new SignInError("The sign-in was cancelled"));
          return;
        }

        if (code === 0 && provider === "copilot") {
          await writeAgentFile(join(this.home(provider), marker), "");
        }

        this.attempts.delete(provider);

        if (code !== 0) {
          const reason = plain(errors || output)
            .trim()
            .split("\n")
            .filter(Boolean)
            .at(-1)
            ?.slice(0, 300);
          const message = reason ?? "The code was not entered in time. Start again.";
          this.errors.set(provider, message);
          reject(new SignInError(message));
        } else {
          reject(new SignInError(`${provider} finished without showing a code`));
        }
      };
      child.on("error", () => void finish(1));
      child.on("close", (code) => void finish(code));
    });

    return attempt.pending;
  }

  async cancel(provider: SignInProvider): Promise<void> {
    const attempt = this.attempts.get(provider);
    this.errors.delete(provider);

    if (attempt) {
      this.attempts.delete(provider);
      killAgentChild(attempt.child);
    }
  }

  async signOut(provider: SignInProvider): Promise<void> {
    await this.cancel(provider);
    const executable = await this.executable(provider);
    const env = await this.environment(provider);

    if (provider === "codex" && executable) {
      const run = asAgent(executable, ["logout"], env as NodeJS.ProcessEnv);
      await new Promise<void>((resolve) => {
        execFile(run.executable, run.args, { env: env as NodeJS.ProcessEnv, timeout: 20_000 }, () => resolve());
      });
    } else if (provider === "copilot") {
      // Copilot has no sign-out command; its saved login is in this file.
      await removeAgentPath(join(env.COPILOT_HOME, "config.json"));
      await removeAgentPath(join(this.home(provider), marker));
    }
  }

  private home(provider: SignInProvider): string {
    return join(this.homes, provider);
  }

  private async environment(provider: SignInProvider): Promise<Record<string, string>> {
    const { variable, folder } = commands[provider];
    const home = this.home(provider);
    const directory = join(home, folder);
    await makeAgentDirectories(home, directory);

    return { PATH: this.path, HOME: home, [variable]: directory };
  }

  private async mergeSettings(folder: string, values: Record<string, unknown>): Promise<void> {
    const file = join(folder, "settings.json");
    let current: Record<string, unknown> = {};

    try {
      current = JSON.parse(String(await readAgentBytes(file, 256 * 1024))) as Record<string, unknown>;
    } catch {
      // No settings yet.
    }

    await writeAgentFile(file, `${JSON.stringify({ ...current, ...values }, null, 2)}\n`);
  }

  private async executable(provider: SignInProvider): Promise<string | undefined> {
    for (const directory of this.path.split(delimiter).filter(Boolean)) {
      const candidate = join(directory, provider);

      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Try the next folder.
      }
    }

    return undefined;
  }

  private async signedIn(provider: SignInProvider, executable: string): Promise<boolean> {
    if (provider === "copilot") {
      return access(join(this.home(provider), marker)).then(
        () => true,
        () => false,
      );
    }

    const env = await this.environment(provider);

    const run = asAgent(executable, ["login", "status"], env as NodeJS.ProcessEnv);

    return new Promise((resolve) => {
      execFile(run.executable, run.args, { env: env as NodeJS.ProcessEnv, timeout: 20_000 }, (error) =>
        resolve(!error),
      );
    });
  }
}
