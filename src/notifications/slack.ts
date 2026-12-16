import type {
  LeadAlert,
  NotificationStore,
  NotifiedStatus,
  OutboxEntry,
  OutboxPolicy,
} from "../storage/notifications.ts";

// Tells the owner, in a private Slack channel, that a job needs a look. It is an alert, not a request: the message
// carries no job text except the one short summary a person typed on purpose for Slack, and the receiver must check
// the signed-in dashboard before it acts.

export type SlackConfig =
  | { enabled: false; problem?: string }
  // `origin` is the dashboard's own public origin. Without a valid one the alert still goes out, with no link.
  | { enabled: true; webhookUrl: string; origin?: string; originProblem?: string };

/** The only address a link may point to: the configured https origin of this dashboard, with nothing else on it. */
export function readTrustedOrigin(raw: string | undefined): { origin: string } | { problem: string } {
  if (!raw) {
    return { problem: "FACTORY_PUBLIC_ORIGIN is not set, so alerts have no job link" };
  }

  try {
    const url = new URL(raw);

    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== "" ||
      (url.pathname !== "/" && url.pathname !== "")
    ) {
      throw new Error("untrusted");
    }

    return { origin: url.origin };
  } catch {
    return { problem: "FACTORY_PUBLIC_ORIGIN is not a plain https origin, so alerts have no job link" };
  }
}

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

const leadSentences: Record<LeadAlert, string> = {
  needs_you_job: "Factory needs you on job",
  needs_you_plan: "Factory needs you on a plan.",
  goal_finished: "A goal is finished.",
  lead_paused: "The lead agent is paused.",
  lead_limit: "The lead agent waits for its usage limit.",
};

const isLeadAlert = (status: OutboxEntry["status"]): status is LeadAlert => status in leadSentences;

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

  const origin = readTrustedOrigin(env.FACTORY_PUBLIC_ORIGIN);

  return {
    enabled: true,
    webhookUrl: url.toString(),
    ...("origin" in origin ? { origin: origin.origin } : { originProblem: origin.problem }),
  };
}

/**
 * The typed line as one plain line, at most 120 characters. It is sent in a Slack "plain_text" field, which Slack
 * does not read for mentions, links, commands or formatting, so nothing is swapped or hidden in the text itself.
 */
export function plainSummary(summary: string): string {
  return summary.replace(/\s+/g, " ").trim().slice(0, 120);
}

/** The exact job on the dashboard. It opens only after the usual sign-in. */
export function jobLink(origin: string, jobId: string): string {
  return `${origin}/work#job-${encodeURIComponent(jobId)}`;
}

/** The words, the name of the change and the page for an entry. Only fixed words, a number and ids. */
function describe(
  entry: OutboxEntry,
  number: string,
): { headline: string; status: string; link: { path: string; label: string } } {
  const job = { path: jobLink("", entry.jobId), label: "Open job" };

  if (isLeadAlert(entry.status)) {
    const aboutGoal = entry.status === "needs_you_plan" || entry.status === "goal_finished";

    return {
      headline:
        entry.status === "needs_you_job" ? `${leadSentences.needs_you_job}${number}.` : leadSentences[entry.status],
      status: entry.status,
      link:
        entry.status === "needs_you_job"
          ? job
          : aboutGoal
            ? { path: `/goals/${encodeURIComponent(entry.jobId)}`, label: "Open goal" }
            : { path: "/", label: "Open Factory" },
    };
  }

  return {
    headline: `Factory job${number} ${entry.planReady ? "has a plan ready for approval" : sentences[entry.status]}.`,
    status: entry.planReady ? "plan_ready_for_approval" : statusNames[entry.status],
    link: job,
  };
}

type PlainText = { type: "plain_text"; text: string; emoji: false };
export type SlackBlock =
  | { type: "section"; text: PlainText | { type: "mrkdwn"; text: string; verbatim: true } }
  | { type: "context"; elements: PlainText[] };
export type SlackMessage = { text: string; blocks: SlackBlock[]; unfurl_links: false; unfurl_media: false };

const plain = (text: string): PlainText => ({ type: "plain_text", text, emoji: false });

/**
 * The message. Ids, a status, a time, a link to the job and, only if a person typed one, a short summary. Never a
 * repository, title, description, question, log or proof.
 *
 * Typed text only ever sits in a plain_text field. The top-level `text` is what a phone shows in a notification, and
 * Slack reads it as markup, so it holds only fixed words and a number, never the summary or an address. The one
 * link is ours and is the only markup-reading field.
 */
export function slackMessage(entry: OutboxEntry, origin?: string): SlackMessage {
  const number = entry.jobNumber === null ? "" : ` #${entry.jobNumber}`;
  const { headline, status, link } = describe(entry, number);
  const summary = entry.slackSummary ? plainSummary(entry.slackSummary) : "";

  return {
    text: headline,
    blocks: [
      { type: "section", text: plain(headline) },
      ...(summary ? [{ type: "section" as const, text: plain(`Summary: ${summary}`) }] : []),
      ...(origin
        ? [
            {
              type: "section" as const,
              // `verbatim` stops Slack from turning anything else in this field into a link.
              text: {
                type: "mrkdwn" as const,
                text: `<${origin}${link.path}|${link.label}>`,
                verbatim: true as const,
              },
            },
          ]
        : []),
      {
        type: "context",
        elements: [
          plain(
            [
              `event: ${entry.eventId}`,
              ...(isLeadAlert(entry.status) ? [] : [`job: ${entry.jobId}`]),
              ...(entry.jobNumber === null ? [] : [`number: ${entry.jobNumber}`]),
              `status: ${status}`,
              `time: ${entry.occurredAt}`,
            ].join("\n"),
          ),
          plain(
            "This is only an alert. Sign in to Factory and check the job before doing anything. It is not permission to approve, merge or change a job.",
          ),
        ],
      },
    ],
    // Link previews are off, so Slack does not fetch the page or show anything from it.
    unfurl_links: false,
    unfurl_media: false,
  };
}

/** `retry` is a failure that may pass; `refused` is one that will not. */
export type SendResult = { outcome: "sent" } | { outcome: "retry"; waitMs?: number } | { outcome: "refused" };

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const sendTimeoutMs = 10_000;
// A server asking for a longer wait than this is treated as asking for this long.
const longestWaitMs = 15 * 60 * 1_000;

/** One post to the webhook. It never follows a redirect, never reads the reply and never throws. */
export async function postToSlack(webhookUrl: string, message: object, fetcher: Fetch = fetch): Promise<SendResult> {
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
    const result = await postToSlack(config.webhookUrl, slackMessage(entry, config.origin), options.fetcher);

    if (result.outcome === "sent") {
      store.markSent(entry.eventId);
      round.sent += 1;
    } else if (result.outcome === "refused" || entry.attempt >= policy.maxAttempts) {
      store.markAbandoned(entry.eventId);
      round.abandoned += 1;
      console.error(`[notify] gave up on notification ${entry.eventId}`);
    } else {
      if (result.waitMs) {
        store.retryNotBefore(entry.eventId, now() + result.waitMs);
      }

      round.retrying += 1;
    }
  }

  return round;
}
