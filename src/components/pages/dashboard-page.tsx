"use client";

import { Plus } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import type { Job } from "../../jobs/model";
import { cn } from "../../lib/cn";
import { listTokens, type TokenStatus } from "../dashboard/api";
import { UsageLimits } from "../dashboard/usage-limits";
import { UsageStats } from "../dashboard/usage-stats";
import { NeedsYou } from "../lead/needs-you";
import { ClaudeExpiryNotice } from "../settings/tokens-card";
import { PageHeader } from "../shell/app-shell";
import { useProject } from "../shell/project-context";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { JobNumber } from "../work/job-number";
import { stageOf, stages, stateText } from "../work/stages";
import { useJobs } from "./use-jobs";

const tones: Record<string, string> = {
  plan: "text-muted-foreground",
  queued: "text-info",
  run: "text-warning",
  check: "text-warning",
  review: "text-primary",
  done: "text-success",
  attention: "text-danger",
};

export function DashboardPage() {
  const { selected, repoId } = useProject();
  const jobs = useJobs();
  const counts = new Map<string, number>();

  for (const job of jobs.items) {
    const stage = stageOf(job) ?? "attention";
    counts.set(stage, (counts.get(stage) ?? 0) + 1);
  }

  const cards = [
    ...stages.map((stage) => ({ id: stage.id, label: stage.label, hint: stage.hint })),
    { id: "attention", label: "Needs attention", hint: "Failed, stopped or interrupted" },
  ];

  return (
    <>
      <PageHeader
        title="Dashboard"
        description={selected ? `${selected.owner}/${selected.name}` : "All repositories"}
        actions={
          <Button asChild>
            <Link href="/work#create-job">
              <Plus />
              New job
            </Link>
          </Button>
        }
      />
      <ClaudeExpiry />
      <NeedsYou onChanged={jobs.refresh} />
      {jobs.error && (
        <p className="m-0 mb-4 text-sm text-danger" role="alert">
          Could not load jobs. {jobs.error}
        </p>
      )}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7">
        {cards.map((card) => (
          <Link
            key={card.id}
            href="/work"
            // Seven cards: the last one fills the row it would otherwise leave half empty.
            className={cn("text-inherit no-underline", card.id === "attention" && "col-span-2 xl:col-span-1")}
          >
            <Card className="h-full transition-colors hover:border-primary">
              <CardHeader>
                <CardTitle className="font-sans text-xs font-normal text-muted-foreground">{card.label}</CardTitle>
              </CardHeader>
              <CardContent>
                <p className={cn("m-0 font-mono text-3xl font-semibold", tones[card.id])}>
                  {jobs.loaded ? (counts.get(card.id) ?? 0) : "…"}
                </p>
                <p className="m-0 mt-1 text-xs text-muted-foreground">{card.hint}</p>
              </CardContent>
            </Card>
          </Link>
        ))}
      </div>
      {jobs.loaded && jobs.nextCursor && (
        <p className="m-0 mt-2 text-xs text-muted-foreground">Counts cover the {jobs.items.length} newest jobs.</p>
      )}
      <UsageLimits />
      <UsageStats repositoryId={repoId} refreshKey={jobs.items.map((job) => job.state).join()} />
      <RecentJobs />
    </>
  );
}

function ClaudeExpiry() {
  const [tokens, setTokens] = useState<TokenStatus[]>([]);

  useEffect(() => {
    // Only a reminder: if the tokens cannot be read, the Settings page says why.
    listTokens().then(setTokens, () => {});
  }, []);

  return <ClaudeExpiryNotice tokens={tokens} />;
}

/** The newest jobs. Each opens its panel on the Work page. */
export function RecentJobList({ jobs }: { jobs: Job[] }) {
  return (
    <ul className="m-0 flex list-none flex-col p-0">
      {jobs.map((job) => (
        <li key={job.id} className="border-t border-border first:border-t-0">
          <Link
            href={`/work#job-${job.id}`}
            className="flex items-center gap-3 py-2 text-inherit no-underline hover:text-primary"
          >
            <span className="min-w-0 flex-1 truncate text-sm">
              <JobNumber number={job.number} />
              {job.title}
            </span>
            <span className="font-mono text-xs text-muted-foreground">{job.provider}</span>
            <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-xs">{stateText(job)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function RecentJobs() {
  const jobs = useJobs();
  const recent = jobs.items.slice(0, 8);

  return (
    <Card className="mt-8">
      <CardHeader>
        <CardTitle>Recent jobs</CardTitle>
      </CardHeader>
      <CardContent>
        {jobs.loaded && recent.length === 0 && (
          <p className="m-0 text-sm text-muted-foreground">
            No jobs yet.{" "}
            <Link href="/work#create-job" className="text-primary">
              Create the first one
            </Link>
            .
          </p>
        )}
        <RecentJobList jobs={recent} />
      </CardContent>
    </Card>
  );
}
