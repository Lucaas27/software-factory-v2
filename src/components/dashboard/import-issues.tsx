import { useState } from "react";
import type { Repository } from "../../repositories/model";
import { DashboardApiError, importRepositoryIssues, listRepositoryIssues, type RepositoryIssue } from "./api";

type Provider = "claude" | "codex" | "copilot";

// Lists a GitHub repository's open issues and imports the chosen ones as held jobs.
export function ImportIssues({ repository, onImported }: { repository: Repository; onImported: () => void }) {
  const [issues, setIssues] = useState<RepositoryIssue[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [chosen, setChosen] = useState<number[]>([]);
  const [provider, setProvider] = useState<Provider>("claude");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [needsToken, setNeedsToken] = useState(false);

  async function load() {
    setPending(true);
    setMessage(null);
    setNeedsToken(false);

    try {
      const result = await listRepositoryIssues(repository);
      setIssues(result.issues);
      setTruncated(result.truncated);
      setChosen([]);
    } catch (error) {
      setNeedsToken(error instanceof DashboardApiError && error.code === "github_not_configured");
      setMessage(error instanceof Error ? error.message : "Could not load issues.");
    } finally {
      setPending(false);
    }
  }

  async function runImport() {
    setPending(true);
    setMessage(null);

    try {
      const result = await importRepositoryIssues(repository, { issues: chosen, provider, changeType: "feat" });
      setMessage(`Imported ${result.imported}, skipped ${result.skipped}. They are held in Plan until you release them.`);
      onImported();
      const refreshed = await listRepositoryIssues(repository);
      setIssues(refreshed.issues);
      setChosen([]);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not import.");
    } finally {
      setPending(false);
    }
  }

  function toggle(number: number) {
    setChosen((current) => current.includes(number)
      ? current.filter((item) => item !== number)
      : current.length < 20 ? [...current, number] : current);
  }

  return (
    <section className="import-issues" aria-label="Import GitHub issues">
      <h2>Import GitHub issues</h2>
      <p>Imported issues become held jobs in Plan. Nothing runs until you release it.</p>
      <button type="button" className="secondary-button" disabled={pending} onClick={() => void load()}>
        {issues ? "Reload open issues" : "Load open issues"}
      </button>
      {issues && issues.length === 0 && <p>No open issues.</p>}
      {issues && issues.length > 0 && (
        <>
          <ul>
            {issues.map((issue) => (
              <li key={issue.number}>
                <label>
                  <input
                    type="checkbox"
                    disabled={issue.jobId !== null || pending}
                    checked={chosen.includes(issue.number)}
                    onChange={() => toggle(issue.number)}
                  />{" "}
                  #{issue.number} {issue.title}
                </label>
                {issue.jobId !== null && <span> already imported</span>}
              </li>
            ))}
          </ul>
          {truncated && <p>Only the newest open issues are listed.</p>}
          <label>
            Agent{" "}
            <select value={provider} onChange={(event) => setProvider(event.target.value as Provider)}>
              <option value="claude">Claude</option>
              <option value="codex">Codex</option>
              <option value="copilot">Copilot</option>
            </select>
          </label>{" "}
          <button
            type="button"
            className="primary-button"
            disabled={pending || chosen.length === 0}
            onClick={() => void runImport()}
          >
            Import {chosen.length} {chosen.length === 1 ? "issue" : "issues"}
          </button>
        </>
      )}
      {message && (
        <p role="status">
          {message}
          {needsToken && (
            <>
              {" "}
              <a href="/settings#tokens">Add token</a>
            </>
          )}
        </p>
      )}
    </section>
  );
}
