"use client";

import { Bot, Cog, RefreshCw, User } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import { listAudit, type AuditEntry } from "../dashboard/api";
import { PageHeader } from "../shell/app-shell";
import { useProject } from "../shell/project-context";
import { Button } from "../ui/button";

type ActorFilter = "all" | AuditEntry["actor"];

const actors = {
  you: { label: "You", icon: User, tone: "bg-primary/15 text-primary" },
  worker: { label: "Worker", icon: Bot, tone: "bg-info/15 text-info" },
  factory: { label: "Factory", icon: Cog, tone: "bg-warning/15 text-warning" },
} as const;

const pageSize = 100;

function dayLabel(at: number): string {
  const day = new Date(at);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);

  if (day.toDateString() === today.toDateString()) {
    return "Today";
  }

  if (day.toDateString() === yesterday.toDateString()) {
    return "Yesterday";
  }

  return day.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

export function AuditPage() {
  const { repoId, repositories } = useProject();
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [filter, setFilter] = useState<ActorFilter>("all");

  const load = useCallback(async (before?: number) => {
    setLoading(true);
    setError(null);

    try {
      const page = await listAudit({ before, repositoryId: repoId || undefined, limit: pageSize });
      setEntries((current) => before === undefined ? page : [...current, ...page]);
      setMore(page.length === pageSize);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load the timeline.");
    } finally {
      setLoading(false);
    }
  }, [repoId]);

  useEffect(() => {
    void load();
  }, [load]);

  const shown = entries.filter((entry) => filter === "all" || entry.actor === filter);
  const repositoryName = (id: string | null) => {
    const repository = id ? repositories.items.find((item) => item.id === id) : undefined;
    return repository ? `${repository.owner}/${repository.name}` : null;
  };
  const groups: { day: string; entries: AuditEntry[] }[] = [];

  for (const entry of shown) {
    const day = dayLabel(entry.at);
    const last = groups.at(-1);

    if (last?.day === day) {
      last.entries.push(entry);
    } else {
      groups.push({ day, entries: [entry] });
    }
  }

  return (
    <>
      <PageHeader
        title="Audit"
        description="Who did what, newest first: jobs created, picked up, approved, retried and merged, and every setting changed."
        actions={(
          <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
            <RefreshCw />Refresh
          </Button>
        )}
      />
      <div className="mb-4 flex flex-wrap gap-1" role="group" aria-label="Show entries by">
        {(["all", "you", "worker", "factory"] as const).map((value) => (
          <Button
            key={value}
            size="sm"
            variant={filter === value ? "default" : "outline"}
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {value === "all" ? "Everyone" : actors[value].label}
          </Button>
        ))}
      </div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {!error && entries.length === 0 && !loading && (
        <p className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
          Nothing has happened yet. Create a job or change a setting and it shows up here.
        </p>
      )}
      {entries.length > 0 && shown.length === 0 && (
        <p className="text-sm text-muted-foreground">No entries from {filter === "all" ? "anyone" : actors[filter].label.toLowerCase()} in this page.</p>
      )}
      <div className="flex flex-col gap-6">
        {groups.map((group) => (
          <section key={group.day} aria-label={group.day}>
            <h2 className="m-0 mb-2 font-mono text-xs uppercase tracking-wide text-muted-foreground">{group.day}</h2>
            <ol className="m-0 flex list-none flex-col rounded-lg border border-border bg-card p-0">
              {group.entries.map((entry) => {
                const actor = actors[entry.actor];
                const Icon = actor.icon;
                const repository = repoId ? null : repositoryName(entry.repositoryId);

                return (
                  <li key={entry.id} className="flex items-start gap-3 border-b border-border px-4 py-2.5 last:border-b-0">
                    <span className={cn("mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full", actor.tone)}>
                      <Icon className="size-3.5" aria-label={actor.label} />
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="text-sm break-words">
                        {entry.jobId ? (
                          <Link href={`/work#job-${entry.jobId}`} className="text-foreground hover:text-primary">
                            {entry.summary}
                          </Link>
                        ) : entry.summary}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {actor.label}{repository ? ` · ${repository}` : ""}
                      </span>
                    </div>
                    <time
                      dateTime={new Date(entry.at).toISOString()}
                      className="shrink-0 font-mono text-xs text-muted-foreground"
                    >
                      {new Date(entry.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
                    </time>
                  </li>
                );
              })}
            </ol>
          </section>
        ))}
      </div>
      {more && (
        <Button
          variant="outline"
          className="mt-4"
          disabled={loading}
          onClick={() => void load(entries.at(-1)?.at)}
        >
          {loading ? "Loading…" : "Show older"}
        </Button>
      )}
    </>
  );
}
