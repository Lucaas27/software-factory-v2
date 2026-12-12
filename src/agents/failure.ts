import { jsonLines } from "../usage/limits.ts";

const maxLength = 300;

// Tokens in the shapes the agents and GitHub use, in case one is echoed back in an error.
const tokenShapes =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|eyJ[A-Za-z0-9_-]{20,})/g;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

/** The first thing the agent said was wrong, from whichever place that agent says it. */
function firstError(provider: string, stdout: string, stderr: string): string | undefined {
  for (const event of jsonLines(stdout)) {
    const type = text(event.type);
    const message =
      // Claude: the final result of a run that failed.
      provider === "claude" && type === "result" && event.is_error === true
        ? text(event.result)
        : // Codex and Copilot: an error event, with the message beside it or inside its data.
          type && /error|failed/.test(type)
          ? (text(event.message) ?? text(field(event.data, "message")) ?? text(field(event.error, "message")))
          : undefined;

    if (message) {
      return message;
    }
  }

  // Copilot also prints a plain "Error: ..." line, and any agent may leave one on stderr.
  const plain = stdout.split(/\r?\n/).find((line) => /^error\b/i.test(line.trim()));

  return (
    text(plain) ??
    text(
      stderr
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .at(-1),
    )
  );
}

/**
 * One line saying why an agent run failed, safe to show on the job: without control characters, with secrets the agent
 * was given or that look like tokens removed, and short. Undefined when the agent said nothing useful.
 */
export function describeFailure(
  provider: string,
  stdout: string,
  stderr: string,
  secrets: Iterable<string> = [],
): string | undefined {
  let message = firstError(provider, stdout, stderr);

  if (!message) {
    return undefined;
  }

  for (const secret of secrets) {
    if (secret.length >= 8) {
      message = message.replaceAll(secret, "••••");
    }
  }

  message = message
    .replace(tokenShapes, "••••")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return message.length > maxLength ? `${message.slice(0, maxLength - 1)}…` : message || undefined;
}
