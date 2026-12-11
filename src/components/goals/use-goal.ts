"use client";

import { useCallback, useEffect, useState } from "react";
import { type GoalDetail, getGoal, readGoalDetail } from "../dashboard/api";

/**
 * One goal, kept live: the server streams a new snapshot whenever the goal, its plan or its chat changes.
 * If the stream is unavailable the page falls back to reading the goal every 20 seconds.
 */
export function useGoal(id: string) {
  const [detail, setDetail] = useState<GoalDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const refresh = useCallback(async () => {
    try {
      setDetail(await getGoal(id));
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The goal could not be read.");
    }
  }, [id]);

  useEffect(() => {
    void refresh();
    let source: EventSource | null = null;

    if (typeof EventSource !== "undefined") {
      source = new EventSource(`/api/v1/goals/${encodeURIComponent(id)}/stream`);
      source.addEventListener("open", () => setLive(true));
      source.addEventListener("error", () => setLive(false));
      source.addEventListener("goal", (event) => {
        try {
          const next = readGoalDetail(JSON.parse((event as MessageEvent<string>).data));

          if (next) {
            setDetail(next);
            setError(null);
          }
        } catch {
          // Ignore a frame that cannot be read; the next one replaces it.
        }
      });
      source.addEventListener("end", (event) => {
        try {
          const reason = (JSON.parse((event as MessageEvent<string>).data) as { reason?: string }).reason;

          // The server ends long streams on purpose; the browser reconnects by itself. Stop only when it can't help.
          if (reason === "gone" || reason === "unauthorized" || reason === "too_large") {
            source?.close();
            setLive(false);
          }
        } catch {
          // Keep the browser's own reconnect.
        }
      });
    }

    const timer = window.setInterval(() => {
      if (!source || source.readyState !== EventSource.OPEN) {
        void refresh();
      }
    }, 20_000);

    return () => {
      source?.close();
      window.clearInterval(timer);
    };
  }, [id, refresh]);

  return { detail, error, live, refresh };
}
