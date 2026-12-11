"use client";

import { useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import type { ProviderLimits } from "../../storage/limits";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { useEnabledProviders } from "../worker-settings/enabled-providers";
import { listLimits } from "./api";

const providerNames: Record<string, string> = { claude: "Claude", codex: "Codex", copilot: "Copilot" };
const windowNames = { five_hour: "5-hour", seven_day: "7-day", month: "Monthly" };

/** A time today as a clock time, a later one with its date. */
function when(at: number, now: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  return at - now < 20 * 60 * 60_000
    ? time
    : `${date.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`;
}

export function UsageLimitsView({ limits, now = Date.now() }: { limits: ProviderLimits[]; now?: number }) {
  return (
    <Card className="mt-8">
      <CardHeader>
        <CardTitle>Usage limits</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {limits.length === 0 && (
          <p className="m-0 text-sm text-muted-foreground">The figures appear after the next job runs.</p>
        )}
        {limits.map((agent) => {
          const name = providerNames[agent.provider] ?? agent.provider;

          return (
            <div key={agent.provider} className="flex flex-col gap-2">
              <span className="text-sm font-medium">{name}</span>
              {agent.pausedUntil !== null && agent.pausedUntil > now && (
                <p role="alert" className="m-0 text-sm text-warning">
                  Limit reached. {name} jobs are paused until {when(agent.pausedUntil, now)}.
                </p>
              )}
              {agent.windows.map((window) => {
                const reset = window.resetsAt !== null && window.resetsAt <= now;
                const percent = reset ? 0 : Math.round((window.used ?? 0) * 100);

                return (
                  <div key={window.window} className="flex flex-col gap-1 text-xs">
                    <span className="flex justify-between gap-2">
                      <span>{windowNames[window.window]}</span>
                      <span className="text-muted-foreground">
                        {percent}%{!reset && window.resetsAt !== null && ` · resets ${when(window.resetsAt, now)}`}
                      </span>
                    </span>
                    <span className="h-1.5 overflow-hidden rounded-full bg-muted">
                      <span
                        className={cn(
                          "block h-full",
                          percent >= 90 ? "bg-danger" : percent >= 70 ? "bg-warning" : "bg-primary",
                        )}
                        style={{ width: `${Math.min(percent, 100)}%` }}
                      />
                    </span>
                  </div>
                );
              })}
              <span className="text-xs text-muted-foreground">As of {when(agent.updatedAt, now)}</span>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

export function UsageLimits() {
  const [limits, setLimits] = useState<ProviderLimits[] | null>(null);

  useEffect(() => {
    const load = () => {
      listLimits().then(setLimits, () => {});
    };

    load();
    const timer = window.setInterval(load, 60_000);

    return () => window.clearInterval(timer);
  }, []);

  const enabled = useEnabledProviders();

  return (
    limits && (
      <UsageLimitsView
        limits={limits.filter((agent) => enabled === null || (enabled as string[]).includes(agent.provider))}
      />
    )
  );
}
