import { expect, test } from "vitest";
import { storePoster } from "../src/server/store-post.ts";
import { SlackApiError } from "../src/slack/client.ts";
import type { SlackText } from "../src/slack/messages.ts";

const message: SlackText = { text: "hi", blocks: [], unfurl_links: false, unfurl_media: false };

test("a message with a ref is recorded as a store message under where Slack put it", async () => {
  const noted: unknown[] = [];
  const post = storePoster({
    send: async () => ({ channel: "D1", ts: "1.1" }),
    noted: (one) => void noted.push(one),
    label: "store",
  });
  await post(message, "sub-1:sent");
  await post(message);
  expect(noted).toEqual([{ kind: "store", ref: "sub-1:sent", channel: "D1", ts: "1.1" }]);
});

test("a message Slack will never take is let go, and any other failure is passed on", async () => {
  const noted: unknown[] = [];
  const failing = (error: Error) =>
    storePoster({
      send: async () => {
        throw error;
      },
      noted: (one) => void noted.push(one),
      label: "store",
    });

  await expect(failing(new SlackApiError("msg_too_long"))(message, "x")).resolves.toBeUndefined();
  await expect(failing(new Error("boom"))(message, "x")).rejects.toThrow("boom");
  expect(noted).toEqual([]);
});
