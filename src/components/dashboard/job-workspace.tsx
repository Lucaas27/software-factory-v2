import type { Job } from "../../jobs/model";
import type { Repository } from "../../repositories/model";
import { JobActions } from "../job-actions/job-actions";
import { releaseJob } from "./api";
import { useState } from "react";

export type JobView = "board" | "list";

// The board shows six stages. The ten job states are unchanged underneath.
export const stages = [
  { id: "plan", label: "Plan", hint: "Held until you release them" },
  { id: "queued", label: "Queued", hint: "Waiting for a worker" },
  { id: "run", label: "Run", hint: "An agent is working" },
  { id: "check", label: "Check", hint: "Checking the result" },
  { id: "review", label: "Review", hint: "Ready for you" },
  { id: "done", label: "Done", hint: "Finished" },
] as const;

export type StageId = (typeof stages)[number]["id"];

const sideExits = ["failed", "stopped", "interrupted"];

// Failed, stopped and interrupted jobs are not on the board: they have no stage.
export function stageOf(job: Job): StageId | null {
  switch (job.state) {
    case "queued":
      return job.held ? "plan" : "queued";
    case "claimed":
    case "working":
    case "waiting":
      return "run";
    case "verifying":
      return "check";
    case "ready":
      return "review";
    case "done":
      return "done";
    default:
      return null;
  }
}

function repositoryName(job: Job, repositories: Repository[]) {
  const repository = repositories.find((item) => item.id === job.repositoryId);
  return repository ? `${repository.owner}/${repository.name}` : `Repository ${job.repositoryId}`;
}

function WaitsFor({ job }: { job: Job }) {
  if (!job.waitsFor?.length) {
    return null;
  }

  return (
    <p className="job-waits">
      Waits for {job.waitsFor.map((waiting) => `${waiting.title} (${waiting.state})`).join(", ")}
    </p>
  );
}

function HeldNotice({ job, onRefresh }: { job: Job; onRefresh: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  if (!job.held) {
    return null;
  }

  async function release() {
    setPending(true);
    setMessage(null);

    try {
      await releaseJob(job.id);
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not release the job.");
    } finally {
      setPending(false);
    }
  }

  return (
    <p className="job-held">
      Held: it will not run until you release it.{" "}
      <button type="button" className="secondary-button" disabled={pending} onClick={() => void release()}>
        Release
      </button>
      {message && <span role="alert"> {message}</span>}
    </p>
  );
}

function JobCard({ job, repositories, onRefresh }: {
  job: Job;
  repositories: Repository[];
  onRefresh: () => Promise<void>;
}) {
  return (
    <article className="job-card">
      <h3>{job.title}</h3>
      {job.description && <p className="job-description">{job.description}</p>}
      <p>{repositoryName(job, repositories)}</p>
      <p>{job.provider} · {job.state}</p>
      <HeldNotice job={job} onRefresh={onRefresh} />
      <WaitsFor job={job} />
      <p>Created {new Date(job.createdAt).toLocaleDateString()}</p>
      <JobActions job={job} onRefresh={onRefresh} />
    </article>
  );
}

export function JobWorkspace({
  view,
  jobs,
  repositories,
  loaded,
  loading,
  error,
  hasMore,
  onLoadMore,
  onRetry,
  onRefresh,
}: {
  view: JobView;
  jobs: Job[];
  repositories: Repository[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  onLoadMore: () => void;
  onRetry: () => void;
  onRefresh: () => Promise<void>;
}) {
  return (
    <section className="job-workspace" aria-label={`${view === "board" ? "Board" : "List"} view`}>
      {!loaded && loading && <p className="workspace-message" role="status">Loading jobs…</p>}
      {error && (
        <div className="workspace-message" role="alert">
          <p>Could not load jobs. {error}</p>
          <button type="button" className="secondary-button" disabled={loading} onClick={onRetry}>Retry</button>
        </div>
      )}
      {loaded && (
        <>
          {view === "board" ? (
            <>
              <div className="pipeline-scroll" role="region" aria-label="Job stages" tabIndex={0}>
                <div className="pipeline">
                  {stages.map((stage) => {
                    const items = jobs.filter((job) => stageOf(job) === stage.id);
                    return (
                      <section className="pipeline-column" key={stage.id} aria-label={stage.label}>
                        <div className="pipeline-heading" title={stage.hint}>
                          <span className={`stage-dot stage-${stage.id}`} aria-hidden="true" />
                          <span>{stage.label}</span>
                          <span className="unknown-count">{items.length}</span>
                        </div>
                        <div className="pipeline-items">
                          {items.map((job) => (
                            <JobCard key={job.id} job={job} repositories={repositories} onRefresh={onRefresh} />
                          ))}
                          {items.length === 0 && <p>No loaded jobs</p>}
                        </div>
                      </section>
                    );
                  })}
                </div>
              </div>
              {jobs.some((job) => sideExits.includes(job.state)) && (
                <section className="needs-attention" aria-label="Needs attention">
                  <h3>Needs attention</h3>
                  <div className="pipeline-items">
                    {jobs.filter((job) => sideExits.includes(job.state)).map((job) => (
                      <JobCard key={job.id} job={job} repositories={repositories} onRefresh={onRefresh} />
                    ))}
                  </div>
                </section>
              )}
            </>
          ) : (
            <div className="job-table-scroll" tabIndex={0} role="region" aria-label="Job list">
              <table className="job-table">
                <caption className="sr-only">Loaded jobs</caption>
                <thead>
                  <tr>
                    <th scope="col">Job</th>
                    <th scope="col">Repository</th>
                    <th scope="col">Agent</th>
                    <th scope="col">State</th>
                    <th scope="col">Created</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((job) => (
                    <tr key={job.id}>
                      <td>
                        <strong>{job.title}</strong>
                        {job.description && <p className="job-description">{job.description}</p>}
                        <HeldNotice job={job} onRefresh={onRefresh} />
                        <WaitsFor job={job} />
                        <JobActions job={job} onRefresh={onRefresh} />
                      </td>
                      <td>{repositoryName(job, repositories)}</td>
                      <td>{job.provider}</td>
                      <td>{job.state}</td>
                      <td>{new Date(job.createdAt).toLocaleDateString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {jobs.length === 0 && !loading && <p className="workspace-message">No jobs in the loaded results.</p>}
          <div className="pagination">
            <span>{jobs.length} loaded {jobs.length === 1 ? "job" : "jobs"}{hasMore ? " · more available" : ""}</span>
            {hasMore && (
              <button type="button" className="secondary-button" disabled={loading} onClick={onLoadMore}>
                {loading ? "Loading…" : "Load more jobs"}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
