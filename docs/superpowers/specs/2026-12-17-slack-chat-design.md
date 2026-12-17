# Slack chat: answer the factory from Slack

Part 2 of the lead agent work. Part 1 is `2026-12-16-lead-agent-design.md`.

## Intent

The owner is told when something waits for them, and can deal with it where they read it: without opening the
dashboard, from a phone.

## What it does

- Each open "Needs you" item is sent to the owner as a direct message from the factory's own Slack app: what it is
  about, the question, the recommendation, the lines a stop matched, and a link to the dashboard.
- An item raised by a stop has an **Allow** button, behind Slack's confirmation dialog. Nothing else clears a stop.
- A reply in the message's thread is the owner's reply: to the lead, or to the agent when the item is an agent's
  question. It is exactly what the dashboard's reply box does.
- An agent's question that waits for the owner without the lead (the lead is off there, or paused) is sent too, and a
  reply in its thread answers it.
- When an item is settled, wherever that happened, its message says so and loses its button.
- Outside a thread the owner can write `status`, `pause`, `resume` or `help`.

## Rules

- Only one Slack member is obeyed: the owner saved in Settings. Events and clicks from anyone else do nothing.
- Only direct messages with the app are read. Edited messages and messages from bots do nothing.
- A request for secret values is never answered from Slack. The message says to open the dashboard.
- An event is handled once, even when Slack delivers it again or the server restarts.
- Text written by agents goes in Slack `plain_text` fields, so it cannot make mentions or links.
- Off until both tokens and the owner are set. Nothing else in the factory depends on it, and a Slack failure never
  holds up a job.

## Approaches

1. **Socket Mode, in the dashboard process** (chosen). An outgoing WebSocket, so no public endpoint and nothing to
   open in Cloudflare Access. Node has a WebSocket client, so no dependency.
2. Events API over HTTPS. Needs a public route past Access and request-signature checking.
3. Polling Slack. No socket, but slow, and buttons do not work without one of the other two.

## Parts

- `src/storage/slack.ts`: owner, which message is about what, events already handled.
- `src/slack/`: API client, message text, handling of what the owner does, the socket.
- `src/server/slack-chat.ts`: a round every few seconds that posts and updates messages and keeps the socket open
  while configured. Started with the other maintenance loops.
- Settings: a Slack card with the two tokens, the member ID and a link that creates the app from a manifest.
- Tokens are sealed with the other stored tokens.

## Not in it

Channels, several owners, starting arbitrary jobs, releases (they follow the factory's setting), and product
planning (part 3 adds its own command here).
