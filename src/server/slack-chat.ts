import { readTrustedOrigin } from "../notifications/slack.ts";
import { postMessage, SlackApiError, type SlackFetch, socketUrl, updateMessage } from "../slack/client.ts";
import { handleSlack, type SlackDeps } from "../slack/handle.ts";
import { itemMessage, settledMessage } from "../slack/messages.ts";
import { SlackSocket, type SocketLike } from "../slack/socket.ts";
import { AuditStore } from "../storage/audit.ts";
import { JobStore } from "../storage/jobs.ts";
import { LeadStore } from "../storage/lead.ts";
import { SlackStore } from "../storage/slack.ts";
import { TokenStore } from "../storage/tokens.ts";

// The Slack chat's loop on the dashboard's server: keeps the connection open, sends the owner what waits for them and
// marks messages whose question has been dealt with. It does nothing until both tokens and the owner are saved.

export type SlackChat = { run: () => Promise<void>; close: () => void };

export function createSlackChat(
  databasePath: string,
  options: { secretKey?: Buffer; origin?: string; fetcher?: SlackFetch; open?: (url: string) => SocketLike },
): SlackChat {
  const fetcher = options.fetcher ?? fetch;
  const trusted = readTrustedOrigin(options.origin);
  const origin = "origin" in trusted ? trusted.origin : undefined;
  const slack = new SlackStore(databasePath);
  const tokens = new TokenStore(databasePath, { secretKey: options.secretKey });
  const jobs = new JobStore(databasePath);
  const lead = new LeadStore(databasePath, { secretKey: options.secretKey });
  const audit = new AuditStore(databasePath);
  let socket: SlackSocket | null = null;
  let running = false;
  let closed = false;
  let said: string | null = null;

  const report = (problem: string | null) => {
    if (closed) {
      return;
    }

    slack.setProblem(problem);

    // Once per problem, not once per round.
    if (problem !== said) {
      console.log(problem ? `[slack] the chat is not working: ${problem}` : "[slack] connected");
      said = problem;
    }
  };

  const depsFor = (botToken: string): SlackDeps => ({
    slack,
    lead,
    jobs,
    log: (entry) => {
      try {
        audit.record(entry);
      } catch {
        console.error("[slack] could not write the audit log");
      }
    },
    say: async (channel, text, thread) => {
      await postMessage(botToken, channel, { text, ...(thread ? { thread_ts: thread } : {}) }, fetcher);
    },
  });

  const onEnvelope = async (envelope: unknown) => {
    // Read for each event: the token may have been replaced since the connection opened.
    const botToken = tokens.read("slack_bot");

    if (!closed && botToken) {
      await handleSlack(depsFor(botToken), envelope);
    }
  };

  const round = async () => {
    const owner = slack.owner();
    const botToken = tokens.read("slack_bot");
    const appToken = tokens.read("slack_app");

    if (!owner || !botToken || !appToken) {
      socket?.stop();
      socket = null;
      return;
    }

    if (socket && socket.appToken !== appToken) {
      socket.stop();
      socket = null;
    }

    socket ??= new SlackSocket({
      appToken,
      url: (token) => socketUrl(token, fetcher),
      onEnvelope,
      onProblem: report,
      ...(options.open ? { open: options.open } : {}),
    });
    await socket.ensure();

    try {
      for (const pending of slack.unposted()) {
        const sent = await postMessage(botToken, owner, itemMessage(pending, origin), fetcher);
        slack.posted({ kind: pending.kind, ref: pending.ref, ...sent });
        report(null);
      }

      for (const message of slack.settled()) {
        try {
          await updateMessage(botToken, message, settledMessage(message.outcome), fetcher);
        } catch (error) {
          // A message the owner deleted has nothing left to mark.
          if (!(error instanceof SlackApiError) || error.code !== "message_not_found") {
            throw error;
          }
        }

        slack.closed(message.channel, message.ts);
      }
    } catch (error) {
      report(error instanceof SlackApiError ? error.code : "unexpected_error");
    }
  };

  return {
    run: async () => {
      if (running || closed) {
        return;
      }

      running = true;

      try {
        await round();
      } finally {
        running = false;
      }
    },
    close: () => {
      closed = true;
      socket?.stop();
      for (const store of [slack, tokens, jobs, lead, audit]) {
        store.close();
      }
    },
  };
}
