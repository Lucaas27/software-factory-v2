import { useEffect, useState } from "react";
import { getUsage, type UsageSummary } from "./api";

type Days = 7 | 30 | 90;

function tokens(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`;
  }

  return value >= 1_000 ? `${(value / 1_000).toFixed(1)}k` : String(value);
}

// Tokens and cost the agents used. Cost shows only what the agent's own CLI reported.
export function UsageStats({ repositoryId, refreshKey }: { repositoryId: string; refreshKey: string }) {
  const [days, setDays] = useState<Days>(30);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    setFailed(false);
    getUsage(days, repositoryId || undefined).then(
      (result) => {
        if (current) {
          setSummary(result);
        }
      },
      () => {
        if (current) {
          setFailed(true);
        }
      },
    );

    return () => {
      current = false;
    };
  }, [days, repositoryId, refreshKey]);

  const total = summary?.total;
  const costNote = !total || total.runs === 0
    ? "No runs yet"
    : total.costKnownRuns === total.runs
      ? `${total.runs} runs`
      : `${total.costKnownRuns} of ${total.runs} runs reported a cost`;

  return (
    <section aria-label="Usage">
      <div className="workspace-toolbar">
        <h2>Usage</h2>
        <label className="repo-picker">
          Period
          <select value={days} onChange={(event) => setDays(Number(event.target.value) as Days)}>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </select>
        </label>
        {failed && <span className="toolbar-note" role="status">Usage could not be loaded.</span>}
      </div>
      <div className="metrics">
        <div className="metric">
          <p>Spend</p>
          <span className="metric-value">{total ? `$${total.costUsd.toFixed(2)}` : "…"}</span>
          <span className="metric-note">{costNote}</span>
        </div>
        <div className="metric">
          <p>Input tokens</p>
          <span className="metric-value">{total ? tokens(total.inputTokens) : "…"}</span>
          <span className="metric-note">Sent to the agent</span>
        </div>
        <div className="metric">
          <p>Output tokens</p>
          <span className="metric-value">{total ? tokens(total.outputTokens) : "…"}</span>
          <span className="metric-note">Written by the agent</span>
        </div>
        <div className="metric">
          <p>Cached tokens</p>
          <span className="metric-value">{total ? tokens(total.cacheReadTokens + total.cacheWriteTokens) : "…"}</span>
          <span className="metric-note">Read from or saved to cache</span>
        </div>
        <div className="metric">
          <p>Agent runs</p>
          <span className="metric-value">{total ? total.runs : "…"}</span>
          <span className="metric-note">In this period</span>
        </div>
      </div>
    </section>
  );
}
