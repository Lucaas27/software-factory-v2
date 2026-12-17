import { z } from "zod";
import type { AuditRecord } from "../storage/audit.ts";
import type { JobStore } from "../storage/jobs.ts";
import type { LeadStore } from "../storage/lead.ts";
import type { SlackStore } from "../storage/slack.ts";

// What the owner does in Slack, carried out. Only the saved owner is obeyed, only in a direct message with the app,
// and each event once.

export type SlackDeps = {
  slack: SlackStore;
  lead: Pick<LeadStore, "item" | "allow" | "reply" | "settings" | "setSettings" | "standDown" | "waiting">;
  jobs: Pick<JobStore, "answer" | "question">;
  log(entry: AuditRecord): void;
  /** Writes to the owner, in the thread of `thread` when given. */
  say(channel: string, text: string, thread?: string): Promise<void>;
};

const messageEvent = z.object({
  type: z.literal("events_api"),
  payload: z.object({
    event_id: z.string(),
    event: z.object({
      type: z.literal("message"),
      channel_type: z.literal("im"),
      channel: z.string(),
      user: z.string(),
      text: z.string(),
      ts: z.string(),
      thread_ts: z.string().optional(),
      subtype: z.undefined().optional(),
      bot_id: z.undefined().optional(),
    }),
  }),
});
const clickEvent = z.object({
  type: z.literal("interactive"),
  payload: z.object({
    type: z.literal("block_actions"),
    user: z.object({ id: z.string() }),
    channel: z.object({ id: z.string() }),
    message: z.object({ ts: z.string() }),
    actions: z.tuple([z.object({ action_id: z.literal("allow"), value: z.string(), action_ts: z.string() })]),
  }),
});

/** What a person typed, without Slack's escaping of it. */
export function typed(text: string): string {
  return text
    .replace(/<((?:https?|mailto):[^|>]+)(?:\|[^>]*)?>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

const already = "This was already dealt with, so nothing was changed.";
const help =
  "Reply in the thread of a message from me to answer it.\n\nOutside a thread:\n" +
  "• status: what waits for you\n• pause: stop the lead agent\n• resume: start it again";

/** One envelope from Slack's socket. Anything that is not the owner talking to the app is ignored. */
export async function handleSlack(deps: SlackDeps, envelope: unknown): Promise<void> {
  const owner = deps.slack.owner();

  if (!owner) {
    return;
  }

  const click = clickEvent.safeParse(envelope);

  if (click.success) {
    const { user, channel, message, actions } = click.data.payload;
    const [{ value, action_ts }] = actions;

    if (user.id === owner && deps.slack.first(`click:${value}:${action_ts}`)) {
      await deps.say(
        channel.id,
        attempt(() => allow(deps, value)),
        message.ts,
      );
    }

    return;
  }

  const received = messageEvent.safeParse(envelope);

  if (!received.success) {
    return;
  }

  const { event_id, event } = received.data.payload;
  const text = typed(event.text);

  if (event.user !== owner || !text || !deps.slack.first(event_id)) {
    return;
  }

  if (event.thread_ts) {
    const thread = event.thread_ts;
    await deps.say(
      event.channel,
      attempt(() => answer(deps, event.channel, thread, text)),
      thread,
    );
    return;
  }

  await deps.say(
    event.channel,
    attempt(() => command(deps, text)),
  );
}

/** An event is handled once, so what goes wrong with it is said rather than tried again. */
function attempt(act: () => string): string {
  try {
    return act();
  } catch {
    return "That didn't work, so nothing was changed. Open the dashboard and try it there.";
  }
}

function allow(deps: SlackDeps, id: string): string {
  const item = deps.lead.waiting().find((open) => open.id === id);

  if (!item) {
    return already;
  }

  deps.lead.allow(id);
  deps.log({
    action: "lead.allowed",
    summary: `Allowed from Slack what the lead agent asked about: ${item.title}`,
    repositoryId: item.repositoryId,
    ...("jobId" in item.subject ? { jobId: item.subject.jobId } : {}),
  });

  return "Allowed. It carries on from here.";
}

const inDashboard = "This asks for a secret, and I don't take those from Slack. Open the dashboard to give it.";

function answer(deps: SlackDeps, channel: string, thread: string, text: string): string {
  const about = deps.slack.at(channel, thread);

  if (!about) {
    return "I don't know what this thread is about. Write status to see what waits for you.";
  }

  const words = text.slice(0, 4_000);

  if (about.kind === "question") {
    const open = deps.slack.questionJob(about.ref);

    if (!open) {
      return already;
    }
    if (open.secrets) {
      return inDashboard;
    }

    deps.jobs.answer(open.jobId, words);
    deps.log({ action: "job.answered", summary: "Answered an agent's question from Slack", jobId: open.jobId });

    return "Sent to the agent.";
  }

  const item = deps.lead.waiting().find((open) => open.id === about.ref);

  if (!item) {
    return already;
  }
  if (item.secrets) {
    return inDashboard;
  }
  // A reply to an agent's question is that agent's answer, so it must still be the question the message showed.
  if (item.kind === "question" && !deps.slack.stillAsks(item.id)) {
    return already;
  }

  deps.lead.reply(item.id, words);
  deps.log({
    action: "lead.replied",
    summary: `Replied from Slack to the lead agent about: ${item.title}`,
    repositoryId: item.repositoryId,
    ...("jobId" in item.subject ? { jobId: item.subject.jobId } : {}),
  });

  return item.kind === "question" ? "Sent to the agent." : "Sent to the lead.";
}

function command(deps: SlackDeps, text: string): string {
  const word = text.toLowerCase();

  if (word === "pause" || word === "resume") {
    const paused = word === "pause";
    deps.lead.setSettings({ paused });
    deps.lead.standDown();
    deps.log({ action: "lead.paused", summary: `${paused ? "Paused" : "Resumed"} the lead agent from Slack` });

    return paused ? "The lead agent is paused. Write resume to start it again." : "The lead agent is running again.";
  }

  if (word === "status") {
    const waiting = deps.lead.waiting();
    const head = `The lead agent is ${deps.lead.settings().paused ? "paused" : "on"}. ${waiting.length} waiting for you.`;

    return [
      head,
      ...waiting
        .slice(0, 15)
        .map((item) => `• ${item.jobNumber === null ? "" : `#${item.jobNumber} `}${plainTitle(item.title)}`),
    ].join("\n");
  }

  return help;
}

// Titles can come from an issue someone else wrote; these are the characters Slack reads as markup.
const plainTitle = (title: string) => title.replace(/[<>&]/g, " ").slice(0, 120);
