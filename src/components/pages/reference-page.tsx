"use client";

import { Archive, ArchiveRestore, Bot, Plus, RefreshCw, User } from "lucide-react";
import Link from "next/link";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import type { Repository } from "../../repositories/model";
import { addReference, listReference, type ReferenceEntry, setReferenceArchived } from "../dashboard/api";
import { PageHeader } from "../shell/app-shell";
import { useProject } from "../shell/project-context";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Field, Input, Select, Textarea } from "../ui/field";
import { Markdown } from "../ui/markdown";

type Tab = "decision" | "note" | "archived";

const tabs: { id: Tab; label: string }[] = [
  { id: "decision", label: "Decisions" },
  { id: "note", label: "Notes" },
  { id: "archived", label: "Archived" },
];

export function ReferencePage() {
  const { repoId, repositories, enabled, selected } = useProject();
  const [tab, setTab] = useState<Tab>("decision");
  const [entries, setEntries] = useState<ReferenceEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      setEntries(await listReference({ repositoryId: repoId || undefined, archived: tab === "archived" }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load the Reference page.");
    } finally {
      setLoading(false);
      setLoaded(true);
    }
  }, [repoId, tab]);

  useEffect(() => {
    void load();
  }, [load]);

  const shown = tab === "archived" ? entries : entries.filter((entry) => entry.kind === tab);

  async function toggle(entry: ReferenceEntry) {
    try {
      await setReferenceArchived(entry.id, !entry.archived);
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "That change could not be saved.");
    }
  }

  return (
    <>
      <PageHeader
        title="Reference"
        description={
          `${selected ? `${selected.owner}/${selected.name}` : "All repositories"} · agents read the newest ` +
          "decisions and notes, up to 24 KB, before every job in a repository"
        }
        actions={
          <>
            <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
              <RefreshCw />
              Refresh
            </Button>
            <Button size="sm" onClick={() => setAdding(true)}>
              <Plus />
              Add
            </Button>
          </>
        }
      />
      <div className="mb-4 inline-flex rounded-md border border-border p-0.5" role="tablist" aria-label="Reference">
        {tabs.map((option) => (
          <button
            key={option.id}
            type="button"
            role="tab"
            aria-selected={tab === option.id}
            onClick={() => setTab(option.id)}
            className={cn(
              "cursor-pointer rounded border-0 bg-transparent px-3 py-1 text-sm text-muted-foreground",
              tab === option.id && "bg-muted text-foreground",
            )}
          >
            {option.label}
          </button>
        ))}
      </div>
      {error && (
        <p role="alert" className="mb-4 text-sm text-danger">
          {error}
        </p>
      )}
      {loaded && shown.length === 0 && !error && (
        <div className="rounded-lg border border-dashed border-border p-10 text-center text-sm text-muted-foreground">
          {tab === "decision"
            ? "No decisions yet. Agents record them while they work, and you can add your own."
            : tab === "note"
              ? "No notes yet. Notes are things every agent should know about a repository."
              : "Nothing archived."}
        </div>
      )}
      <div className="flex flex-col gap-3">
        {shown.map((entry) => (
          <EntryCard
            key={entry.id}
            entry={entry}
            repository={repoId ? undefined : repositories.items.find((item) => item.id === entry.repositoryId)}
            onToggle={() => void toggle(entry)}
          />
        ))}
      </div>
      <AddDialog
        open={adding}
        onOpenChange={setAdding}
        kind={tab === "note" ? "note" : "decision"}
        repositories={enabled}
        defaultRepositoryId={selected?.id ?? (enabled.length === 1 ? enabled[0].id : null)}
        onAdded={(kind) => {
          setTab(kind);
          void load();
        }}
      />
    </>
  );
}

function EntryCard({
  entry,
  repository,
  onToggle,
}: {
  entry: ReferenceEntry;
  repository?: Repository;
  onToggle: () => void;
}) {
  const AuthorIcon = entry.author === "agent" ? Bot : User;

  return (
    <article className="rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="m-0 text-base font-medium">{entry.title}</h2>
        <div className="flex items-center gap-2">
          <Badge tone={entry.kind === "note" ? "info" : "primary"}>{entry.kind === "note" ? "Note" : "Decision"}</Badge>
          <Button
            variant="ghost"
            size="sm"
            onClick={onToggle}
            aria-label={`${entry.archived ? "Restore" : "Archive"} ${entry.title}`}
          >
            {entry.archived ? <ArchiveRestore /> : <Archive />}
            {entry.archived ? "Restore" : "Archive"}
          </Button>
        </div>
      </div>
      <p className="m-0 mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <AuthorIcon className="size-3.5" aria-hidden />
        {entry.author === "agent" ? "An agent" : "You"} · {new Date(entry.createdAt).toLocaleDateString()}
        {repository && ` · ${repository.owner}/${repository.name}`}
        {entry.jobId && (
          <>
            {" · "}
            <Link href={`/work#job-${entry.jobId}`}>open the job</Link>
          </>
        )}
      </p>
      {entry.kind === "note" ? (
        <Markdown className="mt-3 text-sm">{entry.decision}</Markdown>
      ) : (
        <dl className="m-0 mt-3 grid gap-2 text-sm sm:grid-cols-[8rem_1fr]">
          {entry.context && (
            <>
              <dt className="text-muted-foreground">Context</dt>
              <dd className="m-0 min-w-0">
                <Markdown>{entry.context}</Markdown>
              </dd>
            </>
          )}
          <dt className="text-muted-foreground">Decision</dt>
          <dd className="m-0 min-w-0">
            <Markdown>{entry.decision}</Markdown>
          </dd>
          {entry.consequences && (
            <>
              <dt className="text-muted-foreground">Consequences</dt>
              <dd className="m-0 min-w-0">
                <Markdown>{entry.consequences}</Markdown>
              </dd>
            </>
          )}
        </dl>
      )}
    </article>
  );
}

function AddDialog({
  open,
  onOpenChange,
  kind: initialKind,
  repositories,
  defaultRepositoryId,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: "decision" | "note";
  repositories: Repository[];
  defaultRepositoryId: string | null;
  onAdded: (kind: "decision" | "note") => void;
}) {
  const [kind, setKind] = useState(initialKind);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setKind(initialKind);
      setMessage(null);
    }
  }, [open, initialKind]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim();
    setPending(true);
    setMessage(null);

    try {
      await addReference({
        repositoryId: text("repositoryId"),
        kind,
        title: text("title"),
        decision: text("decision"),
        ...(kind === "decision" ? { context: text("context"), consequences: text("consequences") } : {}),
      });
      onOpenChange(false);
      onAdded(kind);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : "It could not be saved.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{kind === "note" ? "Add a note" : "Record a decision"}</DialogTitle>
          <DialogDescription>Every later job in the repository reads it. Never put secrets here.</DialogDescription>
        </DialogHeader>
        <form id="add-reference" className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Kind">
              <Select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)} disabled={pending}>
                <option value="decision">Decision</option>
                <option value="note">Note</option>
              </Select>
            </Field>
            <Field label="Repository">
              <Select name="repositoryId" required defaultValue={defaultRepositoryId ?? ""} disabled={pending}>
                <option value="" disabled>
                  Choose a repository
                </option>
                {repositories.map((repository) => (
                  <option key={repository.id} value={repository.id}>
                    {repository.owner}/{repository.name}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Field label="Title">
            <Input
              name="title"
              required
              maxLength={200}
              disabled={pending}
              placeholder={kind === "note" ? "How to run the app locally" : "Use Zod for every API input"}
            />
          </Field>
          {kind === "decision" && (
            <Field label="Context" hint="Why it came up.">
              <Textarea name="context" rows={2} maxLength={2_000} disabled={pending} />
            </Field>
          )}
          <Field label={kind === "note" ? "Note" : "Decision"}>
            <Textarea name="decision" required rows={4} maxLength={4_000} disabled={pending} />
          </Field>
          {kind === "decision" && (
            <Field label="Consequences" hint="What follows from it.">
              <Textarea name="consequences" rows={2} maxLength={2_000} disabled={pending} />
            </Field>
          )}
          {message && (
            <p role="alert" className="m-0 text-sm text-danger">
              {message}
            </p>
          )}
        </form>
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" form="add-reference" disabled={pending || repositories.length === 0}>
            {pending ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
