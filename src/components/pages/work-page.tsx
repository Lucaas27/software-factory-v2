"use client";

import { Archive, Download, LayoutGrid, List, Plus, RefreshCw, Rocket, Search, Target } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import type { Job } from "../../jobs/model";
import { cn } from "../../lib/cn";
import { archiveDoneJobs } from "../dashboard/api";
import { ImportIssuesDialog } from "../dashboard/import-issues";
import { useLiveJobs } from "../dashboard/use-live-jobs";
import { ActiveGoals, goalHref, NewGoalDialog, useGoals, waitingPlannerJobs } from "../goals/goal-cards";
import { ReleaseDialog } from "../releases/release-dialog";
import { PageHeader } from "../shell/app-shell";
import { useProject } from "../shell/project-context";
import { Button } from "../ui/button";
import { Input, Select } from "../ui/field";
import { JobBoard, JobList, JobSheet } from "../work/job-board";
import { NewJobDialog } from "../work/new-job-dialog";
import { providers } from "../worker-settings/api";
import { enabledOf, ProviderOptions, useEnabledProviders } from "../worker-settings/enabled-providers";
import { useJobs } from "./use-jobs";

type View = "board" | "list";

export function WorkPage() {
  const { selected, enabled, repositories, repoId } = useProject();
  const [archived, setArchived] = useState(false);
  const jobs = useJobs(archived);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [view, setView] = useState<View>("board");
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const goals = useGoals(repoId, archived);
  const router = useRouter();
  const [openId, setOpenId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [agent, setAgent] = useState<"" | Job["provider"]>("");
  const enabledProviders = useEnabledProviders();
  const live = useLiveJobs(
    jobs.items,
    !jobs.accessDenied,
    () => void jobs.refresh(),
    () => jobs.invalidate(),
  );
  const refresh = () => jobs.refresh();
  const archiveDone = async () => {
    setArchiveError(null);

    try {
      await archiveDoneJobs(repoId || undefined);
      await refresh();
      void goals.refresh();
    } catch (reason) {
      setArchiveError(reason instanceof Error ? reason.message : "Could not archive the done jobs.");
    }
  };

  // Links to /work#create-job (from the dashboard) open the new-job dialog; #job-<id> opens a job.
  useEffect(() => {
    const hash = window.location.hash;

    if (hash === "#create-job") {
      setCreating(true);
    } else if (hash === "#new-goal") {
      setPlanning(true);
    } else if (hash.startsWith("#job-")) {
      setOpenId(hash.slice(5));
    }
  }, []);

  // The jobs the board and list are about: a waiting phase's planner job appears once its turn comes.
  const items = useMemo(() => {
    const hidden = waitingPlannerJobs(goals.goals);
    return jobs.items.filter((job) => !hidden.has(job.id));
  }, [jobs.items, goals.goals]);
  const shown = useMemo(() => {
    const words = query.trim().toLowerCase();

    return items.filter(
      (job) =>
        (!agent || job.provider === agent) &&
        (!words || `#${job.number} ${job.title} ${job.description}`.toLowerCase().includes(words)),
    );
  }, [items, query, agent]);
  const openJob = openId ? (jobs.items.find((job) => job.id === openId) ?? null) : null;

  return (
    <>
      <PageHeader
        title="Work"
        description={`${selected ? `${selected.owner}/${selected.name}` : "All repositories"} · ${
          live.state === "live" ? "live updates" : "refreshing every minute"
        }`}
        actions={
          <>
            <Button variant="outline" size="sm" disabled={jobs.loading} onClick={() => void refresh()}>
              <RefreshCw />
              Refresh
            </Button>
            {selected?.provider === "github" && (
              <Button variant="outline" size="sm" onClick={() => setImporting(true)}>
                <Download />
                Import issues
              </Button>
            )}
            {selected && (
              <Button variant="outline" size="sm" onClick={() => setReleasing(true)}>
                <Rocket />
                Release
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => setPlanning(true)}>
              <Target />
              New goal
            </Button>
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus />
              New job
            </Button>
          </>
        }
      />
      <ActiveGoals
        goals={goals.goals}
        repositories={repositories.items}
        archived={archived}
        onChanged={() => {
          void goals.refresh();
          void refresh();
        }}
      />
      {archiveError && (
        <p role="alert" className="m-0 mb-3 text-sm text-danger">
          {archiveError}
        </p>
      )}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1 sm:max-w-sm">
          <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search jobs"
            aria-label="Search jobs"
            className="pl-8"
          />
        </div>
        <Select
          value={agent}
          onChange={(event) => setAgent(event.target.value as typeof agent)}
          aria-label="Agent"
          className="w-auto"
        >
          <option value="">All agents</option>
          <ProviderOptions options={enabledOf(enabledProviders, providers, agent)} />
        </Select>
        <Button
          size="sm"
          variant="outline"
          className="ml-auto"
          aria-pressed={archived}
          onClick={() => setArchived(!archived)}
        >
          <Archive />
          {archived ? "Back to current" : "Show archived"}
        </Button>
        {!archived && (
          <div className="inline-flex rounded-md border border-border p-0.5" role="group" aria-label="Layout">
            {(["board", "list"] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={view === option}
                onClick={() => setView(option)}
                className={cn(
                  "flex cursor-pointer items-center gap-1.5 rounded border-0 bg-transparent px-2.5 py-1 text-xs " +
                    "text-muted-foreground [&_svg]:size-3.5",
                  view === option && "bg-muted text-foreground",
                )}
              >
                {option === "board" ? <LayoutGrid /> : <List />}
                {option === "board" ? "Board" : "List"}
              </button>
            ))}
          </div>
        )}
      </div>
      {!jobs.loaded && jobs.loading && (
        <p className="text-sm text-muted-foreground" role="status">
          Loading jobs…
        </p>
      )}
      {jobs.error && (
        <div role="alert" className="mb-4 flex items-center gap-3 rounded-md border border-danger/40 p-3 text-sm">
          Could not load jobs. {jobs.error}
          <Button size="sm" variant="outline" disabled={jobs.loading} onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      )}
      {jobs.loaded && (
        <>
          {items.length === 0 ? (
            <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border p-10 text-center">
              <p className="m-0 text-sm text-muted-foreground">
                {archived ? "Nothing is archived." : "No current jobs."}
              </p>
              {!archived && (
                <Button size="sm" onClick={() => setCreating(true)}>
                  <Plus />
                  New job
                </Button>
              )}
            </div>
          ) : view === "board" && !archived ? (
            <JobBoard
              jobs={shown}
              repositories={repositories.items}
              showRepository={!repoId}
              onOpen={(job) => setOpenId(job.id)}
              onRefresh={refresh}
              onArchiveDone={() => void archiveDone()}
            />
          ) : (
            <JobList jobs={shown} repositories={repositories.items} onOpen={(job) => setOpenId(job.id)} />
          )}
          <div className="mt-4 flex items-center gap-3 text-xs text-muted-foreground">
            {items.length} {items.length === 1 ? "job" : "jobs"} loaded
            {shown.length !== items.length && `, ${shown.length} shown`}
            {jobs.nextCursor !== null && (
              <Button size="sm" variant="outline" disabled={jobs.loading} onClick={() => void jobs.loadMore()}>
                {jobs.loading ? "Loading…" : "Load more"}
              </Button>
            )}
          </div>
        </>
      )}
      {selected && <ReleaseDialog repository={selected} open={releasing} onOpenChange={setReleasing} />}
      <NewGoalDialog
        open={planning}
        onOpenChange={setPlanning}
        repositories={enabled}
        defaultRepositoryId={selected?.id ?? (enabled.length === 1 ? enabled[0].id : null)}
        onCreated={(goal) => router.push(goalHref(goal))}
      />
      <NewJobDialog
        open={creating}
        onOpenChange={setCreating}
        repositories={enabled}
        defaultRepositoryId={selected?.id ?? (enabled.length === 1 ? enabled[0].id : null)}
        repositoriesLoaded={repositories.loaded}
        jobs={jobs.items}
        onCreated={() => void refresh()}
      />
      {selected?.provider === "github" && (
        <ImportIssuesDialog
          key={selected.id}
          repository={selected}
          open={importing}
          onOpenChange={setImporting}
          onImported={() => void refresh()}
        />
      )}
      <JobSheet job={openJob} repositories={repositories.items} onClose={() => setOpenId(null)} onRefresh={refresh} />
    </>
  );
}
