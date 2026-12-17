import { stopWords } from "../lead/decision.ts";
import type { SlackPending } from "../storage/slack.ts";

// What the owner reads in Slack. Anything an agent or a ticket wrote sits in a plain_text field, which Slack does not
// read for mentions, links or formatting. `text` is what a phone shows and Slack reads it as markup, so it holds only
// fixed words and a number.

type Plain = { type: "plain_text"; text: string; emoji: false };
type Block =
  | { type: "section"; text: Plain | { type: "mrkdwn"; text: string; verbatim: true } }
  | { type: "context"; elements: Plain[] }
  | { type: "actions"; elements: object[] };

export type SlackText = { text: string; blocks: Block[]; unfurl_links: false; unfurl_media: false };

const plain = (text: string, max = 2_900): Plain => ({ type: "plain_text", text: text.slice(0, max), emoji: false });
const section = (text: string): Block => ({ type: "section", text: plain(text) });
const message = (text: string, blocks: Block[]): SlackText => ({
  text,
  blocks,
  unfurl_links: false,
  unfurl_media: false,
});

export function itemMessage(item: SlackPending, origin?: string): SlackText {
  const number = item.number === null ? "" : ` #${item.number}`;
  const headline =
    item.kind === "question"
      ? `An agent asks on job${number}.`
      : `Factory needs you${number ? ` on job${number}` : ""}.`;
  const path = item.goalId
    ? `/goals/${encodeURIComponent(item.goalId)}`
    : `/work#job-${encodeURIComponent(item.jobId ?? "")}`;
  const blocks: Block[] = [section(`${headline}\n${item.title}`), section(item.question)];

  if (item.recommendation) {
    blocks.push(section(`It recommends: ${item.recommendation}`));
  }
  if (item.stops.length) {
    blocks.push(section(`This touches ${item.stops.map((stop) => stopWords[stop]).join(" and ")}.`));
  }
  if (item.matches.length) {
    blocks.push(
      section(
        item.matches
          .slice(0, 8)
          .map((match) => `${match.path}\n  ${match.line}`)
          .join("\n"),
      ),
    );
  }
  if (item.reason) {
    blocks.push({ type: "context", elements: [plain(item.reason, 1_500)] });
  }

  blocks.push({
    type: "context",
    elements: [
      plain(
        item.secrets
          ? "It asks for a secret. Open the dashboard to give it: secrets are not taken from Slack."
          : item.stops.length
            ? "Press Allow to let it through, or reply in this thread. A reply never allows it."
            : "Reply in this thread.",
      ),
    ],
  });

  if (item.kind === "item" && item.stops.length) {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "allow",
          style: "primary",
          text: plain("Allow"),
          value: item.ref,
          confirm: {
            title: plain("Allow this?"),
            text: plain(`It touches ${item.stops.map((stop) => stopWords[stop]).join(" and ")}.`, 290),
            confirm: plain("Allow"),
            deny: plain("Cancel"),
          },
        },
      ],
    });
  }

  if (origin) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `<${origin}${path}|Open in Factory>`, verbatim: true },
    });
  }

  return message(headline, blocks);
}

export function settledMessage(outcome: string): SlackText {
  return message(outcome, [section(outcome)]);
}
