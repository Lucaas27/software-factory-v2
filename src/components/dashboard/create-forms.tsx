import { useRef, useState, type FormEvent } from "react";
import { maxDependencies, type Job } from "../../jobs/model";
import type { Repository } from "../../repositories/model";
import { jobEnvironmentInput } from "../../secrets/env";
import { createJob, registerRepository, type NewJob } from "./api";
import { EnvironmentFields, type EnvironmentRow } from "./environment-fields";

type JobAttempt = { key: string; input: NewJob };

export function CreateJobForm({
  repositories,
  repositoriesLoaded,
  repositoriesHaveMore,
  jobs,
  onCreated,
}: {
  repositories: Repository[];
  repositoriesLoaded: boolean;
  repositoriesHaveMore: boolean;
  // Loaded jobs a new job may wait for.
  jobs: Job[];
  onCreated: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [attempt, setAttempt] = useState<JobAttempt | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [rows, setRows] = useState<EnvironmentRow[]>([]);
  const busy = useRef(false);

  const waitable = jobs.filter((job) => job.state !== "done");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current) {
      return;
    }
    const form = event.currentTarget;
    const data = new FormData(form);
    const filled = rows.filter((row) => row.name.trim() || row.value);
    const environment = jobEnvironmentInput.safeParse(filled.map((row) => ({ name: row.name.trim(), value: row.value })));

    if (!attempt && !environment.success) {
      setMessage(environment.error.issues[0]?.message ?? "Check the environment variables.");
      return;
    }
    const dependsOn = data.getAll("dependsOn").map(String);

    if (!attempt && dependsOn.length > maxDependencies) {
      setMessage(`A job can wait for at most ${maxDependencies} other jobs.`);
      return;
    }
    const currentAttempt: JobAttempt = attempt ?? {
      key: crypto.randomUUID(),
      input: {
        repositoryId: String(data.get("repositoryId")),
        title: String(data.get("title")),
        description: String(data.get("description")),
        provider: String(data.get("provider")) as NewJob["provider"],
        workerId: null,
        changeType: String(data.get("changeType")) as NewJob["changeType"],
        ...(dependsOn.length ? { dependsOn } : {}),
        ...(environment.success && environment.data.length ? { environment: environment.data } : {}),
      },
    };
    busy.current = true;
    setPending(true);
    setMessage(null);
    setAttempt(currentAttempt);
    try {
      await createJob(currentAttempt.input, currentAttempt.key);
      setAttempt(null);
      setRows([]);
      form.reset();
      setMessage("Job created. Refreshing the job list.");
      onCreated();
    } catch (error) {
      setMessage(
        `${error instanceof Error ? error.message : "The request failed."} `
        + "The outcome may be unknown. Retry this same request, or discard it before starting another.",
      );
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <details className="creation-panel" id="create-job">
      <summary>New job</summary>
      <form className="creation-form" onSubmit={submit}>
        <p>Jobs are queued for a worker; creating one does not start execution.</p>
        <fieldset disabled={pending || attempt !== null}>
          <label>
            Repository
            <select name="repositoryId" required defaultValue="">
              <option value="" disabled>Select a repository</option>
              {repositories.map((repository) => (
                <option key={repository.id} value={repository.id}>
                  {repository.provider} · {repository.owner}/{repository.name}
                </option>
              ))}
            </select>
          </label>
          <label>Title <input name="title" required maxLength={300} /></label>
          <label>Description <textarea name="description" rows={4} maxLength={100000} /></label>
          <label>
            Type of change
            <select name="changeType" defaultValue="feat">
              <option value="feat">New feature (feat)</option>
              <option value="fix">Bug fix (fix)</option>
              <option value="perf">Performance (perf)</option>
              <option value="refactor">Refactor (refactor)</option>
              <option value="docs">Documentation (docs)</option>
              <option value="test">Tests (test)</option>
              <option value="build">Build (build)</option>
              <option value="ci">CI (ci)</option>
              <option value="chore">Maintenance (chore)</option>
              <option value="style">Formatting (style)</option>
              <option value="revert">Revert (revert)</option>
            </select>
          </label>
          <label>
            Agent
            <select name="provider" defaultValue="claude">
              <option value="claude">Claude Code</option>
              <option value="codex">Codex</option>
              <option value="copilot">Copilot CLI</option>
            </select>
          </label>
          <label>
            Waits for (optional)
            <select name="dependsOn" multiple size={Math.min(5, Math.max(2, waitable.length))}>
              {waitable.map((job) => (
                <option key={job.id} value={job.id}>{job.title} · {job.state}</option>
              ))}
            </select>
            <small>
              This job is not started until every job you pick is done. Hold Ctrl or Cmd to pick several.
              {waitable.length === 0 && " No loaded job is waiting to finish."}
            </small>
          </label>
          <EnvironmentFields rows={rows} onChange={setRows} />
        </fieldset>
        {!repositoriesLoaded && <p>Loading repositories, or the repository list is unavailable.</p>}
        {repositoriesLoaded && repositories.length === 0 && <p>Register a repository before creating a job.</p>}
        {repositoriesHaveMore && <p>Only loaded repositories are listed. Load more in the repositories section.</p>}
        <div className="form-actions">
          <button type="submit" className="form-button" disabled={pending || (!attempt && repositories.length === 0)}>
            {pending ? "Creating…" : attempt ? "Retry same request" : "Create job"}
          </button>
          {attempt && !pending && (
            <button type="button" className="secondary-button" onClick={() => {
              setAttempt(null);
              setMessage("Request discarded locally. It may still have created a job; refresh the list before trying again.");
            }}>
              Discard request
            </button>
          )}
        </div>
        {message && <p className="form-message" role="status">{message}</p>}
      </form>
    </details>
  );
}

export function CreateRepositoryForm({ onCreated }: { onCreated: () => void }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const busy = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current) {
      return;
    }
    const form = event.currentTarget;
    const data = new FormData(form);
    busy.current = true;
    setPending(true);
    setMessage(null);
    try {
      await registerRepository({
        provider: String(data.get("provider")) as "github" | "bitbucket",
        owner: String(data.get("owner")),
        name: String(data.get("name")),
        defaultBranch: String(data.get("defaultBranch")),
      });
      form.reset();
      setMessage("Repository registered. Refreshing the repository list.");
      onCreated();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The request failed.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <details className="creation-panel" id="register-repository">
      <summary>Register repository</summary>
      <form className="creation-form" onSubmit={submit}>
        <p>Registers local metadata only; the branch is not verified remotely.</p>
        <fieldset disabled={pending}>
          <label>
            Provider
            <select name="provider" defaultValue="github">
              <option value="github">GitHub</option>
              <option value="bitbucket">Bitbucket Cloud</option>
            </select>
          </label>
          <label>Owner or workspace <input name="owner" required maxLength={100} /></label>
          <label>Repository name <input name="name" required maxLength={100} /></label>
          <label>Default branch <input name="defaultBranch" required maxLength={255} defaultValue="main" /></label>
        </fieldset>
        <button type="submit" className="form-button" disabled={pending}>
          {pending ? "Registering…" : "Register repository"}
        </button>
        {message && <p className="form-message" role="status">{message}</p>}
      </form>
    </details>
  );
}
