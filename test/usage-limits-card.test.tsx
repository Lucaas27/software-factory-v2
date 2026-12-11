import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { UsageLimitsView } from "../src/components/dashboard/usage-limits";

const now = Date.UTC(2026, 11, 11, 12);
const hour = 60 * 60_000;
const claude = {
  provider: "claude", updatedAt: now - hour, pausedUntil: null,
  windows: [
    { window: "five_hour" as const, used: 0.09, resetsAt: now + hour },
    { window: "seven_day" as const, used: 0.42, resetsAt: now + 100 * hour },
  ],
};

test("both windows are shown with how much is used", () => {
  const output = renderToStaticMarkup(<UsageLimitsView limits={[claude]} now={now} />);

  expect(output).toContain("Claude");
  expect(output).toContain("5-hour");
  expect(output).toContain("9%");
  expect(output).toContain("7-day");
  expect(output).toContain("42%");
  expect(output).not.toContain("paused");
});

// Figures come from the last run, so a window that has reset since must not still look used.
test("a window past its reset reads as unused", () => {
  const output = renderToStaticMarkup(<UsageLimitsView limits={[claude]} now={now + 2 * hour} />);

  expect(output).not.toContain("9%");
  expect(output).toContain("0%");
  expect(output).toContain("42%");
});

test("a paused agent says until when", () => {
  const output = renderToStaticMarkup(
    <UsageLimitsView limits={[{ ...claude, provider: "codex", pausedUntil: now + hour }]} now={now} />,
  );

  expect(output).toContain("Codex jobs are paused until");
});

test("before anything has run, it says when figures will appear", () => {
  expect(renderToStaticMarkup(<UsageLimitsView limits={[]} now={now} />)).toContain("after the next job");
});
