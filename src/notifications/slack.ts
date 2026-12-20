import { postMessage, SlackApiError, type SlackFetch } from "../slack/client.ts";
import type { SlackText } from "../slack/messages.ts";
import type {
  LeadAlert,
  NotificationStore,
  NotifiedStatus,
  OutboxEntry,
  OutboxPolicy,
} from "../storage/notifications.ts";

// Tells the owner, as a direct message from the Slack app, that a job needs a look. It is an alert, not a request: the message
// carries no job text except the one short summary a person typed on purpose for Slack, and the receiver must check
// the signed-in dashboard before it acts.

export type SlackConfig =
  | { enabled: false; problem?: string }
  // `token` is the Slack app's bot token and `to` the owner's member ID, both from the Slack chat's setup.
  // `origin` is the dashboard's own public origin. Without a valid one the alert still goes out, with no link.
  | { enabled: true; token: string; to: string; origin?: string; originProblem?: string };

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
 * Whether job alerts are on: switched on in the environment, and the Slack chat is set up (a bot token and the owner),
 * since the alerts are sent through it. Without the chat, the problem says so.
 */
export function readSlackConfig(
  env: Record<string, string | undefined>,
  target: { token: string; to: string } | null,
): SlackConfig {
  if (env.FACTORY_NOTIFY_SLACK_ENABLED !== "true") {
    return { enabled: false };
  }

  if (!target) {
    return { enabled: false, problem: "the Slack chat has no bot token or owner yet (see Settings, Slack)" };
  }

  const origin = readTrustedOrigin(env.FACTORY_PUBLIC_ORIGIN);

  return {
    enabled: true,
    token: target.token,
    to: target.to,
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

export type Fetch = SlackFetch;

// Slack's words for trouble on its side or on the way there, which a later try may get past.
const passing = new Set([
  "unreachable",
  "ratelimited",
  "internal_error",
  "service_unavailable",
  "fatal_error",
  "request_timeout",
]);
// A server asking for a longer wait than this is treated as asking for this long.
const longestWaitMs = 15 * 60 * 1_000;

/** One message to the owner. It never throws. A refused token, an unknown person or a message Slack will not take is not retried. */
export async function postToOwner(
  config: { token: string; to: string },
  message: object,
  fetcher: Fetch = fetch,
): Promise<SendResult> {
  try {
    await postMessage(config.token, config.to, message as SlackText, fetcher);

    return { outcome: "sent" };
  } catch (error) {
    // Nothing from the error is kept beyond Slack's short code: nothing in it can carry the token.
    if (error instanceof SlackApiError && passing.has(error.code)) {
      return error.retryAfter
        ? { outcome: "retry", waitMs: Math.min(error.retryAfter * 1_000, longestWaitMs) }
        : { outcome: "retry" };
    }

    return error instanceof SlackApiError ? { outcome: "refused" } : { outcome: "retry" };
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
    const result = await postToOwner(config, slackMessage(entry, config.origin), options.fetcher);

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
