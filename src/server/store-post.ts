import { neverSent, SlackApiError } from "../slack/client.ts";
import type { SlackText } from "../slack/messages.ts";
import type { SlackPosted } from "../storage/slack.ts";

/**
 * Posts a message to the owner. With a `ref` the message is recorded as a store message, so a reply in its thread is
 * understood. A message Slack will never take is let go, once logged, because it would hold the state back for good.
 */
export function storePoster(options: {
  send(message: SlackText): Promise<{ channel: string; ts: string }>;
  noted(message: SlackPosted): void;
  label: string;
}): (message: SlackText, ref?: string) => Promise<void> {
  return async (message, ref) => {
    try {
      const sent = await options.send(message);

      if (ref) {
        options.noted({ kind: "store", ref, channel: sent.channel, ts: sent.ts });
      }
    } catch (error) {
      if (!(error instanceof SlackApiError && neverSent.has(error.code))) {
        throw error;
      }

      console.error(`[${options.label}] Slack would not take a message: ${error.code}`);
    }
  };
}
