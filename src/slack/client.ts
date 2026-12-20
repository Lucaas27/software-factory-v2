import { z } from "zod";
import type { SlackText } from "./messages.ts";

// The few calls the Slack chat makes. A problem carries Slack's short error code and never a token or an address.

export class SlackApiError extends Error {
  readonly code: string;
  /** Seconds Slack asked to wait before another try, when it said so (a rate limit). */
  readonly retryAfter: number | undefined;

  constructor(code: string, retryAfter?: number) {
    super(`Slack answered ${code}`);
    this.name = "SlackApiError";
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

// Slack's words for a message it will not take, however often it is sent.
export const neverSent = new Set(["invalid_blocks", "invalid_blocks_format", "msg_too_long", "invalid_arguments"]);

export type SlackFetch = (url: string, init: RequestInit) => Promise<Response>;

const answer = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  channel: z.string().optional(),
  ts: z.string().optional(),
  url: z.string().optional(),
});

async function call(token: string, method: string, body: object, fetcher: SlackFetch) {
  let parsed: z.infer<typeof answer>;
  let wait: number | undefined;

  try {
    const response = await fetcher(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const seconds = Number(response.headers.get("retry-after"));
    wait = Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
    parsed = answer.parse(await response.json());
  } catch {
    throw new SlackApiError("unreachable");
  }

  if (!parsed.ok) {
    // Slack's codes are words with underscores; anything else is not repeated.
    throw new SlackApiError(
      parsed.error && /^[a-z0-9_]{1,80}$/.test(parsed.error) ? parsed.error : "unknown_error",
      wait,
    );
  }

  return parsed;
}

/** Sends to a channel, or to a person by their member ID. Returns where the message landed. */
export async function postMessage(
  token: string,
  to: string,
  message: SlackText | { text: string; thread_ts?: string },
  fetcher: SlackFetch = fetch,
): Promise<{ channel: string; ts: string }> {
  const sent = await call(token, "chat.postMessage", { channel: to, ...message }, fetcher);

  if (!sent.channel || !sent.ts) {
    throw new SlackApiError("unknown_error");
  }

  return { channel: sent.channel, ts: sent.ts };
}

export async function updateMessage(
  token: string,
  at: { channel: string; ts: string },
  message: SlackText,
  fetcher: SlackFetch = fetch,
): Promise<void> {
  await call(
    token,
    "chat.update",
    { channel: at.channel, ts: at.ts, text: message.text, blocks: message.blocks },
    fetcher,
  );
}

/** The address of a new Socket Mode connection. It carries a ticket, so it is never logged. */
export async function socketUrl(appToken: string, fetcher: SlackFetch = fetch): Promise<string> {
  const { url } = await call(appToken, "apps.connections.open", {}, fetcher);

  if (!url || new URL(url).protocol !== "wss:") {
    throw new SlackApiError("unknown_error");
  }

  return url;
}
