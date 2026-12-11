"use client";

import { RepositoryDelivery } from "./repository-delivery";
import { useCallback, useEffect, useRef, useState } from "react";
import { ImportIssues } from "./import-issues";
import { UsageStats } from "./usage-stats";
import { WorkerSettings } from "../worker-settings/worker-settings";
import { Icon } from "./icon";
import { listJobs, listRepositories } from "./api";
import { CreateJobForm, CreateRepositoryForm } from "./create-forms";
import { JobWorkspace, type JobView } from "./job-workspace";
import { Sidebar } from "./sidebar";
import { usePages } from "./use-pages";
import { useLiveJobs } from "./use-live-jobs";

export function Dashboard() {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [dark, setDark] = useState(false);
  const [view, setView] = useState<JobView>("board");
  const navigationToggle = useRef<HTMLButtonElement>(null);
  const accessBlocked = useRef(false);
  const [repoId, setRepoId] = useState("");
  const loadJobs = useCallback((cursor?: string) => listJobs(cursor, repoId || undefined), [repoId]);
  const jobs = usePages(loadJobs, repoId);
  const repositories = usePages(listRepositories);
  const enabledRepositories = repositories.items.filter((repository) => repository.enabled);
  const selected = enabledRepositories.find((repository) => repository.id === repoId) ?? null;

  // The choice lives in the URL (?repo=) and in localStorage.
  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("repo");
    setRepoId(fromUrl ?? window.localStorage.getItem("factory.repo") ?? "");
  }, []);

  // An unknown or disabled repository falls back to all repositories.
  useEffect(() => {
    if (repoId && repositories.loaded && repositories.nextCursor === null && !selected) {
      changeRepo("");
    }
  }, [repoId, repositories.loaded, repositories.nextCursor, selected]);

  function changeRepo(id: string) {
    setRepoId(id);
    const url = new URL(window.location.href);
    if (id) {
      url.searchParams.set("repo", id);
      window.localStorage.setItem("factory.repo", id);
    } else {
      url.searchParams.delete("repo");
      window.localStorage.removeItem("factory.repo");
    }
    window.history.replaceState(null, "", url);
  }

  const live = useLiveJobs(
    jobs.items,
    !jobs.accessDenied && !repositories.accessDenied,
    () => void jobs.refresh(),
    () => {
      jobs.invalidate();
      repositories.invalidate();
    },
  );
  const liveLabel = live.state === "live"
    ? `${live.count} job streams live · all loaded jobs refresh every minute`
    : live.state === "access-denied"
      ? "Access lost · sign in again"
      : live.state === "polling"
        ? jobs.items.length === 0
          ? "No jobs streaming · refreshing every minute"
          : "Live streams unavailable · refreshing every minute"
        : live.state === "reconnecting"
          ? "Live streams reconnecting · refreshing every minute"
          : "Connecting live streams · refreshing every minute";

  useEffect(() => {
    if (!jobs.accessDenied && !repositories.accessDenied) {
      accessBlocked.current = false;
    } else if (!accessBlocked.current) {
      accessBlocked.current = true;
      if (!jobs.accessDenied) {
        jobs.invalidate();
      }
      if (!repositories.accessDenied) {
        repositories.invalidate();
      }
    }
  }, [jobs.accessDenied, jobs.invalidate, repositories.accessDenied, repositories.invalidate]);

  useEffect(() => {
    if (mobileOpen) {
      document.querySelector<HTMLAnchorElement>("#dashboard-navigation a[aria-current]")?.focus();
    }
  }, [mobileOpen]);

  return (
    <div
      className="dashboard"
      data-theme={dark ? "dark" : "light"}
      onKeyDown={(event) => {
        if (event.key === "Escape" && mobileOpen) {
          setMobileOpen(false);
          navigationToggle.current?.focus();
        }
      }}
    >
      <a className="skip-link" href="#main-content">Skip to content</a>
      <Sidebar
        collapsed={collapsed}
        dark={dark}
        mobileOpen={mobileOpen}
        onCollapse={() => setCollapsed(!collapsed)}
        onThemeChange={() => setDark(!dark)}
        onNavigate={() => setMobileOpen(false)}
      />
      <div className="main-column">
        <header className="page-header">
          <button
            ref={navigationToggle}
            className="icon-button mobile-nav-toggle"
            type="button"
            aria-label={mobileOpen ? "Close navigation" : "Open navigation"}
            aria-expanded={mobileOpen}
            aria-controls="dashboard-navigation"
            onClick={() => setMobileOpen(!mobileOpen)}
          >
            <Icon name="menu" />
          </button>
          <h1>Jobs</h1>
          <span className="header-divider" aria-hidden="true" />
          <span className="page-context">Factory overview</span>
          <span className="header-status"><span className="status-dot" />{live.state === "live" ? "Live" : "Updates"}</span>
          <form action="/auth/logout" method="post">
            <button type="submit" className="sign-out-button">Sign out</button>
          </form>
        </header>

        <main id="main-content" tabIndex={-1}>
          <div className="page-intro">
            <div>
              <p className="eyebrow">CONTROL PLANE</p>
              <h2>Your factory jobs</h2>
              <p>Track execution, review outcomes, and manage delivery.</p>
            </div>
            <a
              className="primary-button"
              href="#create-job"
              onClick={() => {
                const panel = document.getElementById("create-job");
                if (panel instanceof HTMLDetailsElement) {
                  panel.open = true;
                }
              }}
            >
              <Icon name="plus" /> New job
            </a>
          </div>

          {(jobs.accessDenied || repositories.accessDenied) && (
            <div className="connection-notice" role="alert">
              <p>Access to factory data was lost. Sign in again or retry after your access is restored.</p>
              <button type="button" className="secondary-button" onClick={() => {
                void jobs.refresh();
                void repositories.refresh();
              }}>
                Retry access
              </button>
            </div>
          )}

          <section className="creation-section" aria-label="Create">
            <CreateJobForm
              repositories={enabledRepositories}
              repositoriesLoaded={repositories.loaded}
              repositoriesHaveMore={repositories.nextCursor !== null}
              jobs={jobs.items}
              onCreated={() => void jobs.refresh()}
            />
            <CreateRepositoryForm onCreated={() => void repositories.refresh()} />
          </section>

          <UsageStats repositoryId={selected ? repoId : ""} refreshKey={jobs.items.map((job) => job.state).join()} />

          <div className="workspace-toolbar">
            <h2>Jobs</h2>
            <label className="repo-picker">
              Repository
              <select value={selected ? repoId : ""} onChange={(event) => changeRepo(event.target.value)}>
                <option value="">All repositories</option>
                {enabledRepositories.map((repository) => (
                  <option key={repository.id} value={repository.id}>{repository.owner}/{repository.name}</option>
                ))}
              </select>
            </label>
            <div className="view-switch" role="group" aria-label="Job layout">
              {(["board", "list"] as const).map((option) => (
                <button
                  type="button"
                  key={option}
                  className="view-button"
                  aria-pressed={view === option}
                  onClick={() => setView(option)}
                >
                  <Icon name={option} />{option === "board" ? "Board" : "List"}
                </button>
              ))}
            </div>
            <button type="button" className="secondary-button" disabled={jobs.loading} onClick={() => void jobs.refresh()}>
              Refresh jobs
            </button>
            <span className="toolbar-note">Counts reflect loaded jobs only</span>
          </div>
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
          <section className="repositories-section" aria-labelledby="repositories-heading">
            <div className="section-header">
              <h2 id="repositories-heading">Repositories</h2>
              <button
                type="button"
                className="secondary-button"
                disabled={repositories.loading}
                onClick={() => void repositories.refresh()}
              >
                Refresh repositories
              </button>
            </div>
            {!repositories.loaded && repositories.loading && <p role="status">Loading repositories…</p>}
            {repositories.error && (
              <div role="alert" className="form-message">
                <p>Could not load repositories. {repositories.error}</p>
                <button type="button" className="secondary-button" onClick={() => void repositories.refresh()}>
                  Retry
                </button>
              </div>
            )}
            {repositories.loaded && (
              <>
                {repositories.items.length === 0 ? <p>No repositories registered.</p> : (
                  <ul className="repository-list">
                    {repositories.items.map((repository) => (
                      <li key={repository.id}>
                        <strong>{repository.owner}/{repository.name}</strong>
                        <span>{repository.provider} · default branch: {repository.defaultBranch}</span>
                        <RepositoryDelivery repository={repository} onChanged={() => void repositories.refresh()} />
                      </li>
                    ))}
                  </ul>
                )}
                <div className="pagination">
                  <span>{repositories.items.length} loaded repositories{repositories.nextCursor ? " · more available" : ""}</span>
                  {repositories.nextCursor && (
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={repositories.loading}
                      onClick={() => void repositories.loadMore()}
                    >
                      {repositories.loading ? "Loading…" : "Load more repositories"}
                    </button>
                  )}
                </div>
              </>
            )}
          </section>
          <WorkerSettings />
        </main>

        <footer className="page-footer">
          <span>Software Factory <span className="footer-separator">/</span> Control plane</span>
          <span role="status"><span className="status-dot" />{liveLabel}</span>
        </footer>
      </div>
    </div>
  );
}
