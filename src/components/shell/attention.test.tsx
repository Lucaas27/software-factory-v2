import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { attention, keepFresh, QuestionNotice } from "./attention";

afterEach(() => {
  vi.useRealTimers();
});

it("counts what needs you and says when an agent is waiting for an answer", () => {
  const jobs = [{ state: "ready" }, { state: "waiting" }, { state: "working" }, { state: "done" }];

  expect(attention(jobs)).toEqual({ count: 2, asking: 1 });
  expect(attention([{ state: "ready" }])).toEqual({ count: 1, asking: 0 });
});

it("points to the questions, and says nothing when there are none", () => {
  expect(renderToStaticMarkup(<QuestionNotice asking={1} onShow={() => {}} />)).toContain(
    "An agent is waiting for your answer",
  );
  expect(renderToStaticMarkup(<QuestionNotice asking={2} onShow={() => {}} />)).toContain(
    "2 agents are waiting for your answers",
  );
  expect(renderToStaticMarkup(<QuestionNotice asking={0} onShow={() => {}} />)).toBe("");
});

it("reads the jobs again on a timer and on coming back to the tab, until stopped", () => {
  vi.useFakeTimers();
  const refresh = vi.fn();
  let listener: (() => void) | undefined;
  const page = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: (_type: string, added: () => void) => {
      listener = added;
    },
    removeEventListener: () => {
      listener = undefined;
    },
  };
  const stop = keepFresh(refresh, page);

  vi.advanceTimersByTime(30_000);
  expect(refresh).toHaveBeenCalledTimes(1);

  page.visibilityState = "hidden";
  listener!();
  vi.advanceTimersByTime(30_000);
  expect(refresh).toHaveBeenCalledTimes(1);

  page.visibilityState = "visible";
  listener!();
  expect(refresh).toHaveBeenCalledTimes(2);

  stop();
  vi.advanceTimersByTime(60_000);
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(listener).toBeUndefined();
});
