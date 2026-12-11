"use client";

import { useEffect, useRef, useState } from "react";
import type { Repository } from "../../repositories/model";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { Field, Select } from "../ui/field";
import { DashboardApiError, importRepositoryIssues, listRepositoryIssues, type RepositoryIssue } from "./api";

type Provider = "claude" | "codex" | "copilot";

// Lists a GitHub repository's open issues and imports the chosen ones as held jobs.
export function ImportIssuesDialog({ repository, open, onOpenChange, onImported }: {
  repository: Repository;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: () => void;
}) {
  const [issues, setIssues] = useState<RepositoryIssue[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [chosen, setChosen] = useState<number[]>([]);
  const [provider, setProvider] = useState<Provider>("claude");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [needsToken, setNeedsToken] = useState(false);
  const loadedOnce = useRef(false);

  // The first time the dialog opens, list the issues straight away.
  useEffect(() => {
    if (open && !loadedOnce.current) {
      loadedOnce.current = true;
      void load();
    }
  });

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
      setMessage(`Imported ${result.imported}, skipped ${result.skipped}. They wait in Plan until you release them.`);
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
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Import GitHub issues</DialogTitle>
          <DialogDescription>
            From {repository.owner}/{repository.name}. Imported issues wait in Plan; nothing runs until you release
            them.
          </DialogDescription>
        </DialogHeader>
        {pending && issues === null && <p className="m-0 text-sm text-muted-foreground">Loading open issues…</p>}
        {issues && issues.length === 0 && <p className="m-0 text-sm text-muted-foreground">No open issues.</p>}
        {issues && issues.length > 0 && (
          <ul className="m-0 max-h-72 list-none overflow-y-auto rounded-md border border-border p-1">
            {issues.map((issue) => (
              <li key={issue.number}>
                <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted">
                  <input
                    type="checkbox"
                    className="accent-primary"
                    disabled={issue.jobId !== null || pending}
                    checked={chosen.includes(issue.number)}
                    onChange={() => toggle(issue.number)}
                  />
                  <span className="font-mono text-xs text-muted-foreground">#{issue.number}</span>
                  <span className="truncate">{issue.title}</span>
                  {issue.jobId !== null && <span className="ml-auto text-xs text-muted-foreground">imported</span>}
                </label>
              </li>
            ))}
          </ul>
        )}
        {truncated && <p className="m-0 text-xs text-muted-foreground">Only the newest open issues are listed.</p>}
        {issues && issues.length > 0 && (
          <Field label="Agent">
            <Select value={provider} onChange={(event) => setProvider(event.target.value as Provider)}>
              <option value="claude">Claude Code</option>
              <option value="codex">Codex</option>
              <option value="copilot">Copilot CLI</option>
            </Select>
          </Field>
        )}
        {message && (
          <p role="status" className="m-0 text-sm">
            {message}
            {needsToken && (
              <>
                {" "}
                <a href="/settings#tokens" className="text-primary">Check the connection</a>
              </>
            )}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={() => void load()}>
            {issues ? "Reload" : "Load open issues"}
          </Button>
          <Button disabled={pending || chosen.length === 0} onClick={() => void runImport()}>
            Import {chosen.length} {chosen.length === 1 ? "issue" : "issues"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
