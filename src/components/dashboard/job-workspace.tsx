import type { Job } from "../../jobs/model";
import type { Repository } from "../../repositories/model";
import { JobActions } from "../job-actions/job-actions";

export type JobView = "board" | "list";

const states = [
  "queued", "claimed", "working", "waiting", "verifying",
  "ready", "done", "failed", "stopped", "interrupted",
] as const;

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
            <div className="pipeline-scroll" role="region" aria-label="Job states" tabIndex={0}>
              <div className="pipeline">
                {states.map((state) => {
                  const items = jobs.filter((job) => job.state === state);
                  return (
                    <section className="pipeline-column" key={state} aria-label={state}>
                      <div className="pipeline-heading">
                        <span className={`stage-dot stage-${state}`} aria-hidden="true" />
                        <span className="capitalize">{state}</span>
                        <span className="unknown-count">{items.length}</span>
                      </div>
                      <div className="pipeline-items">
                        {items.map((job) => (
                          <JobCard
                            key={job.id}
                            job={job}
                            repositories={repositories}
                            onRefresh={onRefresh}
                          />
                        ))}
                        {items.length === 0 && <p>No loaded jobs</p>}
                      </div>
                    </section>
                  );
                })}
              </div>
            </div>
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
