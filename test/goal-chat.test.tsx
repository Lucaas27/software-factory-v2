import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { GoalDetail } from "../src/components/dashboard/api";
import { agentLabel, GoalChat, messageTime } from "../src/components/goals/goal-chat";

const now = new Date(2026, 11, 14, 18, 30).getTime();

test("an agent is named with its model and effort", () => {
  expect(agentLabel({ provider: "claude", model: "opus", effort: "medium" })).toBe("Claude · Opus · medium effort");
  expect(agentLabel({ provider: "codex", model: "gpt-5.2-codex" })).toBe("Codex · gpt-5.2-codex");
  expect(agentLabel({ provider: "copilot" })).toBe("Copilot · default model");
});

test("a message from another day carries its date", () => {
  expect(messageTime(new Date(2026, 11, 14, 9, 5).getTime(), now)).toMatch(/^0?9:05/);
  expect(messageTime(new Date(2026, 11, 13, 9, 5).getTime(), now)).toContain("13");
});

test("the chat says who plans, and who wrote each reply and when", () => {
  const detail = {
    goal: {
      id: "g",
      state: "draft",
      provider: "codex",
      planner: { provider: "claude", model: "sonnet", effort: "low" },
    },
    messages: [
      { id: 1, author: "you", text: "Why?", createdAt: now },
      { id: 2, author: "planner", text: "Because.", createdAt: now, agent: { provider: "claude", model: "opus" } },
    ],
  } as unknown as GoalDetail;
  const output = renderToStaticMarkup(<GoalChat detail={detail} />);

  expect(output).toContain("Claude · Sonnet · low effort");
  expect(output).toContain("Claude · Opus");
  expect(output.match(/<time /g)).toHaveLength(2);
});
