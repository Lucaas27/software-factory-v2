"use client";

import { LayoutGrid, List, Plus, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import { CreateJobForm } from "../dashboard/create-forms";
import { ImportIssues } from "../dashboard/import-issues";
import { JobWorkspace, type JobView } from "../dashboard/job-workspace";
import { useLiveJobs } from "../dashboard/use-live-jobs";
import { PageHeader } from "../shell/app-shell";
import { useProject } from "../shell/project-context";
import { Button } from "../ui/button";
import { useJobs } from "./use-jobs";

function openCreateForm() {
  const panel = document.getElementById("create-job");

  if (panel instanceof HTMLDetailsElement) {
    panel.open = true;
    panel.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

export function WorkPage() {
  const { selected, enabled, repositories } = useProject();
  const jobs = useJobs();
  const [view, setView] = useState<JobView>("board");
  const live = useLiveJobs(jobs.items, !jobs.accessDenied, () => void jobs.refresh(), () => jobs.invalidate());

  // A link to /work#create-job opens the new-job form.
  useEffect(() => {
    if (window.location.hash === "#create-job") {
      openCreateForm();
    }
  }, []);

  return (
    <>
      <PageHeader
        title="Work"
        description={`${selected ? `${selected.owner}/${selected.name}` : "All repositories"} · ${
          live.state === "live" ? "live updates" : "refreshing every minute"
        }`}
        actions={(
          <>
            <div className="inline-flex rounded-md border border-border p-0.5" role="group" aria-label="Layout">
              {(["board", "list"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={view === option}
                  aria-label={option === "board" ? "Board" : "List"}
                  onClick={() => setView(option)}
                  className={cn(
                    "flex cursor-pointer items-center gap-1.5 rounded border-0 bg-transparent px-2.5 py-1 text-xs "
                      + "text-muted-foreground [&_svg]:size-3.5",
                    view === option && "bg-muted text-foreground",
                  )}
                >
                  {option === "board" ? <LayoutGrid /> : <List />}{option === "board" ? "Board" : "List"}
                </button>
              ))}
            </div>
            <Button variant="outline" size="sm" disabled={jobs.loading} onClick={() => void jobs.refresh()}>
              <RefreshCw />Refresh
            </Button>
            <Button size="sm" onClick={openCreateForm}><Plus />New job</Button>
          </>
        )}
      />
      <div className="legacy-section">
        <CreateJobForm
          repositories={enabled}
          repositoriesLoaded={repositories.loaded}
          repositoriesHaveMore={repositories.nextCursor !== null}
          jobs={jobs.items}
          onCreated={() => void jobs.refresh()}
        />
        {selected?.provider === "github" && (
          <ImportIssues repository={selected} onImported={() => void jobs.refresh()} />
        )}
        <JobWorkspace
          view={view}
          jobs={jobs.items}
          repositories={repositories.items}
          loaded={jobs.loaded}
          loading={jobs.loading}
          error={jobs.error}
          hasMore={jobs.nextCursor !== null}
          onLoadMore={() => void jobs.loadMore()}
          onRetry={() => void jobs.refresh()}
          onRefresh={() => jobs.refresh()}
        />
      </div>
    </>
  );
}
