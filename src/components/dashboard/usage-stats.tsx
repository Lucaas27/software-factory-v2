import { useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { getUsage, type UsageSummary, type UsageTotals } from "./api";

type Days = 7 | 30 | 90;

function formatTokens(value: number): string {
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
  const costNote =
    !total || total.runs === 0
      ? "No agent runs yet"
      : total.costKnownRuns === total.runs
        ? `${total.runs} runs`
        : `${total.costKnownRuns} of ${total.runs} runs reported a cost`;
  const cards = [
    { label: "Total spend", value: total ? `$${total.costUsd.toFixed(2)}` : "…", note: costNote },
    { label: "Input tokens", value: total ? formatTokens(total.inputTokens) : "…", note: "Sent to the agent" },
    { label: "Output tokens", value: total ? formatTokens(total.outputTokens) : "…", note: "Written by the agent" },
    {
      label: "Cached tokens",
      value: total ? formatTokens(total.cacheReadTokens + total.cacheWriteTokens) : "…",
      note: "Read from or saved to cache",
    },
  ];

  return (
    <section aria-labelledby="usage-heading" className="mt-8">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h2 id="usage-heading" className="m-0 font-mono text-base font-semibold">
          Token usage
        </h2>
        <div className="ml-auto inline-flex rounded-md border border-border p-0.5" role="group" aria-label="Period">
          {([7, 30, 90] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={days === option}
              onClick={() => setDays(option)}
              className={cn(
                "cursor-pointer rounded border-0 bg-transparent px-2.5 py-1 font-mono text-xs text-muted-foreground",
                days === option && "bg-muted text-foreground",
              )}
            >
              {option}d
            </button>
          ))}
        </div>
      </div>
      {failed && (
        <p className="m-0 mb-3 text-sm text-danger" role="status">
          Usage could not be loaded.
        </p>
      )}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cards.map((card) => (
          <Card key={card.label}>
            <CardHeader>
              <CardTitle className="font-sans text-xs font-normal text-muted-foreground">{card.label}</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="m-0 font-mono text-2xl font-semibold">{card.value}</p>
              <p className="m-0 mt-1 text-xs text-muted-foreground">{card.note}</p>
            </CardContent>
          </Card>
        ))}
      </div>
      {summary && <LeadUsage lead={summary.lead} />}
      <UsageChart byDay={summary?.byDay ?? []} days={days} />
    </section>
  );
}

/** What the lead agent used of the totals above. Nothing is shown where it has not run. */
export function LeadUsage({ lead }: { lead: UsageTotals }) {
  if (lead.runs === 0) {
    return null;
  }

  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-border bg-card px-4 py-3 text-sm">
      <span className="font-medium">Lead agent</span>
      <span className="text-xs text-muted-foreground">
        {lead.runs} {lead.runs === 1 ? "run" : "runs"}, included above
      </span>
      <span className="ml-auto flex flex-wrap gap-x-4 font-mono text-xs">
        <span>{formatTokens(lead.inputTokens)} in</span>
        <span>{formatTokens(lead.outputTokens)} out</span>
        <span>{formatTokens(lead.cacheReadTokens + lead.cacheWriteTokens)} cached</span>
        <span>{lead.costKnownRuns > 0 ? `$${lead.costUsd.toFixed(2)}` : "no cost reported"}</span>
      </span>
    </div>
  );
}

type DayRow = {
  day: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

// Tokens per day as plain bars: no chart library, one bar per day in the period.
function UsageChart({ byDay, days }: { byDay: DayRow[]; days: Days }) {
  const today = new Date();
  const series = Array.from({ length: days }, (_, index) => {
    const date = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (days - 1 - index)),
    );
    const key = date.toISOString().slice(0, 10);
    const row = byDay.find((item) => item.day === key);

    return { key, tokens: row ? row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens : 0 };
  });
  const max = Math.max(1, ...series.map((item) => item.tokens));

  return (
    <Card className="mt-3">
      <CardHeader>
        <CardTitle>Tokens per day</CardTitle>
      </CardHeader>
      <CardContent>
        {/* SVG attributes, not inline styles: the page's content security policy blocks style attributes. */}
        <svg
          className="block h-32 w-full"
          viewBox={`0 0 ${series.length * 10} 100`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`Tokens per day for the last ${days} days`}
        >
          {series.map((item, index) => {
            const height = Math.max(2, (item.tokens / max) * 100);

            return (
              <rect
                key={item.key}
                x={index * 10 + 1}
                y={100 - height}
                width={8}
                height={height}
                rx={1}
                className={item.tokens ? "fill-primary" : "fill-muted"}
              >
                <title>{`${item.key}: ${formatTokens(item.tokens)} tokens`}</title>
              </rect>
            );
          })}
        </svg>
        <div className="mt-1 flex justify-between font-mono text-[10px] text-muted-foreground">
          <span>{series[0]?.key}</span>
          <span>{series.at(-1)?.key}</span>
        </div>
      </CardContent>
    </Card>
  );
}
