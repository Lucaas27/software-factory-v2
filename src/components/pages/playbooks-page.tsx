"use client";

import { type BookOpen, FolderGit2, Lock } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import type { Repository } from "../../repositories/model";
import { listPlaybooks, type PlaybookDocument, setRepositoryPlaybook } from "../dashboard/api";
import { PageHeader } from "../shell/app-shell";
import { useProject } from "../shell/project-context";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/field";
import { Markdown } from "../ui/markdown";

const maxLength = 20_000;

function RepositoryPlaybook({ repository, onSaved }: { repository: Repository; onSaved: () => void }) {
  const saved = repository.playbook ?? "";
  const [text, setText] = useState(saved);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => setText(saved), [saved]);
  useEffect(() => setMessage(null), [repository.id]);

  async function save() {
    setPending(true);
    setMessage(null);

    try {
      await setRepositoryPlaybook(repository, text);
      setMessage({ text: "Saved. Jobs claimed from now on read it.", error: false });
      onSaved();
    } catch (reason) {
      setMessage({ text: reason instanceof Error ? reason.message : "Could not save.", error: true });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-sm text-muted-foreground">
        Every job in{" "}
        <span className="font-mono text-foreground">
          {repository.owner}/{repository.name}
        </span>{" "}
        reads these instructions after the factory playbook. Use them for this project&apos;s conventions: how to run
        it, where things live, what to avoid. A <span className="font-mono">.factory/playbook.md</span> file in the
        repository is read after this.
      </p>
      <Textarea
        aria-label={`Playbook for ${repository.owner}/${repository.name}`}
        value={text}
        maxLength={maxLength}
        disabled={pending}
        onChange={(event) => setText(event.target.value)}
        className="min-h-[24rem] font-mono text-xs leading-relaxed"
        placeholder={
          "## How to run it\n\nnpm ci, then npm run dev on port 3000.\n\n## Rules\n\n- Keep components in src/components."
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={pending || text === saved} onClick={() => void save()}>
          {pending ? "Saving…" : "Save playbook"}
        </Button>
        {text !== saved && (
          <Button variant="ghost" disabled={pending} onClick={() => setText(saved)}>
            Discard changes
          </Button>
        )}
        <span className="text-xs text-muted-foreground">
          {text.length.toLocaleString()} / {maxLength.toLocaleString()}
        </span>
        {message && (
          <span
            role={message.error ? "alert" : "status"}
            className={message.error ? "text-sm text-danger" : "text-sm text-muted-foreground"}
          >
            {message.text}
          </span>
        )}
      </div>
    </div>
  );
}

export function PlaybooksPage() {
  const { repositories, selected } = useProject();
  const [documents, setDocuments] = useState<PlaybookDocument[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string>("factory");

  useEffect(() => {
    listPlaybooks().then(setDocuments, (reason: unknown) => {
      setError(reason instanceof Error ? reason.message : "Could not load the playbooks.");
    });
  }, []);

  // Opening the page with a repository selected shows that repository's playbook.
  useEffect(() => {
    if (selected) {
      setChosen(`repository:${selected.id}`);
    }
  }, [selected?.id]);

  const document = documents.find((entry) => entry.id === chosen);
  const repository = chosen.startsWith("repository:")
    ? repositories.items.find((item) => `repository:${item.id}` === chosen)
    : undefined;
  const item = (id: string, label: string, detail: string, icon: typeof BookOpen, badge?: string) => {
    const Icon = icon;
    return (
      <li key={id}>
        <button
          type="button"
          onClick={() => setChosen(id)}
          aria-current={chosen === id}
          className={cn(
            "flex w-full cursor-pointer items-start gap-2 rounded-md border-0 bg-transparent px-3 py-2 text-left",
            "text-sm text-foreground hover:bg-muted",
            chosen === id && "bg-muted",
          )}
        >
          <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate">{label}</span>
            <span className="truncate text-xs text-muted-foreground">{detail}</span>
          </span>
          {badge && <Badge className="shrink-0">{badge}</Badge>}
        </button>
      </li>
    );
  };

  return (
    <>
      <PageHeader
        title="Playbooks"
        description="What agents read before they start: the factory's rules, a reference for features and fixes, and your instructions for each repository."
      />
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
        <nav aria-label="Playbooks" className="flex flex-col gap-4">
          <div>
            <h2 className="m-0 mb-1 px-3 font-mono text-xs uppercase tracking-wide text-muted-foreground">Built in</h2>
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {documents.map((entry) => item(entry.id, entry.title, `For ${entry.appliesTo}`, Lock))}
            </ul>
          </div>
          <div>
            <h2 className="m-0 mb-1 px-3 font-mono text-xs uppercase tracking-wide text-muted-foreground">
              Repositories
            </h2>
            {repositories.loaded && repositories.items.length === 0 && (
              <p className="m-0 px-3 text-xs text-muted-foreground">Add a repository to write its playbook.</p>
            )}
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {repositories.items.map((entry) =>
                item(
                  `repository:${entry.id}`,
                  `${entry.owner}/${entry.name}`,
                  entry.playbook ? `${entry.playbook.length.toLocaleString()} characters` : "No instructions yet",
                  FolderGit2,
                  entry.playbook ? "custom" : undefined,
                ),
              )}
            </ul>
          </div>
        </nav>
        <section className="min-w-0 rounded-lg border border-border bg-card p-4" aria-live="polite">
          {repository ? (
            <>
              <h2 className="m-0 mb-3 font-mono text-base">
                {repository.owner}/{repository.name}
              </h2>
              <RepositoryPlaybook repository={repository} onSaved={() => void repositories.refresh()} />
            </>
          ) : document ? (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <h2 className="m-0 font-mono text-base">{document.title}</h2>
                <Badge>read-only</Badge>
                <span className="text-xs text-muted-foreground">For {document.appliesTo}</span>
              </div>
              {document.source && (
                <p className="m-0 mb-3 whitespace-pre-wrap text-xs text-muted-foreground">{document.source}</p>
              )}
              {document.content ? (
                <Markdown breaks={false} className="max-h-[70vh] overflow-auto rounded-md bg-background p-3 text-sm">
                  {document.content}
                </Markdown>
              ) : (
                <p className="m-0 text-sm text-muted-foreground">This playbook file was not found on the server.</p>
              )}
            </>
          ) : (
            <p className="m-0 text-sm text-muted-foreground">Choose a playbook.</p>
          )}
        </section>
      </div>
    </>
  );
}
