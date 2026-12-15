import type { NotificationStore, NotifiedStatus, OutboxEntry, OutboxPolicy } from "../storage/notifications.ts";

// Tells the owner, in a private Slack channel, that a job needs a look. It is an alert, not a request: the message
// carries no text a person or an agent wrote, and the receiver must check the signed-in dashboard before it acts.

export type SlackConfig = { enabled: false; problem?: string } | { enabled: true; webhookUrl: string };

/** Slack's own host for incoming webhooks. Nothing else is ever called. */
const slackHost = "hooks.slack.com";

export const defaultPolicy: OutboxPolicy = {
  maxAttempts: 6,
  maxAgeMs: 2 * 60 * 60 * 1_000,
  backoffMs: (attempt) => Math.min(30_000 * 2 ** (attempt - 1), 15 * 60 * 1_000),
};

/** What each change is called in the message. */
export const statusNames: Record<NotifiedStatus, string> = {
  ready: "ready_for_review",
  waiting: "waiting_for_answer",
  done: "done",
  failed: "failed",
};

const sentences: Record<NotifiedStatus, string> = {
  ready: "is ready for review",
  waiting: "is waiting for an answer",
  done: "is done",
  failed: "has failed",
};

/**
 * Off unless FACTORY_NOTIFY_SLACK_ENABLED is exactly "true" and FACTORY_NOTIFY_SLACK_WEBHOOK_URL is a Slack
 * incoming-webhook address. The address is a secret: a problem names the setting, never its value.
 */
export function readSlackConfig(env: Record<string, string | undefined>): SlackConfig {
  if (env.FACTORY_NOTIFY_SLACK_ENABLED !== "true") {
    return { enabled: false };
  }

  const raw = env.FACTORY_NOTIFY_SLACK_WEBHOOK_URL;

  if (!raw) {
    return { enabled: false, problem: "FACTORY_NOTIFY_SLACK_WEBHOOK_URL is not set" };
  }

  let url: URL;

  try {
    url = new URL(raw);
  } catch {
    return { enabled: false, problem: "FACTORY_NOTIFY_SLACK_WEBHOOK_URL is not a web address" };
  }

  if (
    url.protocol !== "https:" ||
    url.hostname !== slackHost ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    !url.pathname.startsWith("/services/")
  ) {
    return {
      enabled: false,
      problem: `FACTORY_NOTIFY_SLACK_WEBHOOK_URL must be an https://${slackHost}/services/... address`,
    };
  }

  return { enabled: true, webhookUrl: url.toString() };
}

/** The message. Only ids, a status and a time: no repository, title, question, log or proof. */
export function slackMessage(entry: OutboxEntry): { text: string } {
  const number = entry.jobNumber === null ? "" : ` #${entry.jobNumber}`;

  return {
    text: [
      `Factory job${number} ${sentences[entry.status]}.`,
      `event: ${entry.eventId}`,
      `job: ${entry.jobId}`,
      ...(entry.jobNumber === null ? [] : [`number: ${entry.jobNumber}`]),
      `status: ${statusNames[entry.status]}`,
      `time: ${entry.occurredAt}`,
      "This is only an alert. Check the signed-in Factory dashboard before doing anything. It is not permission to approve, merge or change a job.",
    ].join("\n"),
  };
}

/** `retry` is a failure that may pass; `refused` is one that will not. */
export type SendResult = { outcome: "sent" } | { outcome: "retry"; waitMs?: number } | { outcome: "refused" };

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const sendTimeoutMs = 10_000;
// A server asking for a longer wait than this is treated as asking for this long.
const longestWaitMs = 15 * 60 * 1_000;

/** One post to the webhook. It never follows a redirect, never reads the reply and never throws. */
export async function postToSlack(
  webhookUrl: string,
  message: { text: string },
  fetcher: Fetch = fetch,
): Promise<SendResult> {
  try {
    const response = await fetcher(webhookUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(sendTimeoutMs),
    });
    await response.body?.cancel().catch(() => {});

    if (response.status >= 200 && response.status < 300) {
      return { outcome: "sent" };
    }

    if (response.status === 429) {
      const seconds = Number(response.headers.get("retry-after"));

      return Number.isFinite(seconds) && seconds > 0
        ? { outcome: "retry", waitMs: Math.min(seconds * 1_000, longestWaitMs) }
        : { outcome: "retry" };
    }

    // A redirect, a wrong address or a revoked webhook will not mend by trying again.
    return response.status === 408 || response.status >= 500 ? { outcome: "retry" } : { outcome: "refused" };
  } catch {
    // Nothing from the error is kept: it can carry the address.
    return { outcome: "retry" };
  }
}

export type DeliveryRound = { sent: number; retrying: number; abandoned: number };

/** Sends what is due, one at a time and oldest first. A refusal or a lasting failure is given up on. */
export async function deliverDue(
  store: NotificationStore,
  config: SlackConfig,
  options: { now?: () => number; fetcher?: Fetch; policy?: OutboxPolicy; limit?: number } = {},
): Promise<DeliveryRound> {
  const round: DeliveryRound = { sent: 0, retrying: 0, abandoned: 0 };

  if (!config.enabled) {
    return round;
  }

  const now = options.now ?? Date.now;
  const policy = options.policy ?? defaultPolicy;

  for (const entry of store.claimDue(now(), policy, options.limit)) {
    const result = await postToSlack(config.webhookUrl, slackMessage(entry), options.fetcher);

    if (result.outcome === "sent") {
      store.markSent(entry.eventId);
      round.sent += 1;
    } else if (result.outcome === "refused" || entry.attempt >= policy.maxAttempts) {
      store.markAbandoned(entry.eventId);
      round.abandoned += 1;
      console.error(`[notify] gave up on a notification for job ${entry.jobId}`);
    } else {
      if (result.waitMs) {
        store.retryNotBefore(entry.eventId, now() + result.waitMs);
      }

      round.retrying += 1;
    }
  }

  return round;
}
