"use client";

import { ExternalLink, GitBranch, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { Repository } from "../../repositories/model";
import { parseRepositorySource } from "../../repositories/parse-source";
import {
  registerRepository,
  removeRepository,
  setRepositoryAutoRelease,
  setRepositoryChecks,
  setRepositoryDelivery,
  setRepositoryEnabled,
} from "../dashboard/api";
import { RepositoryLead } from "../lead/lead-settings";
import { PageHeader } from "../shell/app-shell";
import { useProject } from "../shell/project-context";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Field, Input, Select, Textarea } from "../ui/field";
import { Pager, paginate } from "../ui/pager";
import { Switch } from "../ui/switch";
import { RepositoryChecklist } from "./repository-checklist";
import { RepositoryConnections } from "./repository-connections";
import { RepositorySecrets } from "./repository-secrets";

const pageSize = 6;

type DeliveryChoice = "inherit" | "manual" | "open_pr" | "auto_merge";

const deliveryLabels: Record<DeliveryChoice, string> = {
  inherit: "Use the default from Settings",
  manual: "Keep the branch, I push it myself",
  open_pr: "Open a pull request",
  auto_merge: "Open a pull request and merge when checks pass",
};

function deliveryOf(repository: Repository): DeliveryChoice {
  return repository.deliveryMode === "manual" ||
    repository.deliveryMode === "open_pr" ||
    repository.deliveryMode === "auto_merge"
    ? repository.deliveryMode
    : "inherit";
}

function repositoryUrl(repository: Repository): string {
  const host = repository.provider === "github" ? "https://github.com" : "https://bitbucket.org";
  return `${host}/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
}

function AddRepositoryDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: (repository: { owner: string; name: string }) => void;
}) {
  const [source, setSource] = useState("");
  const [branch, setBranch] = useState("main");
  const [delivery, setDelivery] = useState<DeliveryChoice>("inherit");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const parsed = parseRepositorySource(source);

  useEffect(() => {
    if (open) {
      setSource("");
      setBranch("main");
      setDelivery("inherit");
      setError(null);
    }
  }, [open]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (busy.current || !parsed) {
      return;
    }

    busy.current = true;
    setPending(true);
    setError(null);

    try {
      await registerRepository({
        ...parsed,
        defaultBranch: branch.trim(),
        ...(delivery !== "inherit" ? { deliveryMode: delivery } : {}),
      });
      onAdded(parsed);
      onOpenChange(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not add the repository.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>Add a repository</DialogTitle>
            <DialogDescription>
              Paste its link or type owner/name. The worker downloads it when its first job runs, so private GitHub
              repositories need you to be signed in with GitHub, and Bitbucket ones a token in Settings.
            </DialogDescription>
          </DialogHeader>
          <Field
            label="Repository"
            hint={
              source.trim() === ""
                ? "For example https://github.com/octocat/Hello-World or git@bitbucket.org:team/app.git"
                : parsed
                  ? `${parsed.provider === "github" ? "GitHub" : "Bitbucket"}: ${parsed.owner}/${parsed.name}`
                  : "Use a GitHub or Bitbucket link, an SSH remote, or owner/name."
            }
          >
            <Input
              autoFocus
              required
              value={source}
              onChange={(event) => setSource(event.target.value)}
              placeholder="https://github.com/owner/name"
              aria-invalid={source.trim() !== "" && !parsed}
            />
          </Field>
          <Field label="Branch" hint="Jobs start from this branch and pull requests target it.">
            <Input required maxLength={255} value={branch} onChange={(event) => setBranch(event.target.value)} />
          </Field>
          <Field label="When a job finishes">
            <Select value={delivery} onChange={(event) => setDelivery(event.target.value as DeliveryChoice)}>
              {Object.entries(deliveryLabels).map(([value, label]) => (
                <option key={value} value={value} disabled={value === "auto_merge" && parsed?.provider === "bitbucket"}>
                  {label}
                  {value === "auto_merge" ? " (GitHub only)" : ""}
                </option>
              ))}
            </Select>
          </Field>
          {error && (
            <p role="alert" className="m-0 text-sm text-danger">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !parsed || !branch.trim()}>
              {pending ? "Adding…" : "Add repository"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RepositoryCard({
  repository,
  selected,
  onChanged,
  onOpen,
}: {
  repository: Repository;
  selected: boolean;
  onChanged: () => void;
  onOpen: () => void;
}) {
  const id = useId();
  const saved = (repository.checks ?? []).join("\n");
  const [checks, setChecks] = useState(saved);
  const [pending, setPending] = useState(false);
  const commands = checks
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  useEffect(() => setChecks(saved), [saved]);
  const [removing, setRemoving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  async function save(action: () => Promise<void>, done: string) {
    setPending(true);
    setMessage(null);

    try {
      await action();
      setMessage({ text: done, error: false });
      onChanged();
    } catch (reason) {
      setMessage({ text: reason instanceof Error ? reason.message : "Could not save.", error: true });
    } finally {
      setPending(false);
    }
  }

  return (
    <Card className={selected ? "border-primary/60" : undefined}>
      <CardHeader className="flex-row items-center gap-2">
        <CardTitle className="min-w-0 flex-1 truncate font-mono text-base">
          {repository.owner}/{repository.name}
        </CardTitle>
        <Badge>{repository.provider === "github" ? "GitHub" : "Bitbucket"}</Badge>
        {selected && <Badge tone="primary">selected</Badge>}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <GitBranch className="size-3.5" aria-hidden />
            {repository.defaultBranch}
          </span>
          <a
            href={repositoryUrl(repository)}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1 text-primary"
          >
            <ExternalLink className="size-3.5" aria-hidden />
            Open on {repository.provider === "github" ? "GitHub" : "Bitbucket"}
          </a>
        </div>
        <div className="flex items-center justify-between gap-3">
          <div className="flex flex-col">
            <span id={`${id}-enabled`} className="text-sm font-medium">
              Enabled
            </span>
            <span className="text-xs text-muted-foreground">Shown in the repository picker and the Work board.</span>
          </div>
          <Switch
            aria-labelledby={`${id}-enabled`}
            checked={repository.enabled}
            disabled={pending}
            onCheckedChange={(enabled) =>
              void save(
                () => setRepositoryEnabled(repository, enabled),
                enabled ? "Enabled." : "Hidden from the picker.",
              )
            }
          />
        </div>
        {repository.provider === "github" && (
          <div className="flex items-center justify-between gap-3">
            <div className="flex flex-col">
              <span id={`${id}-release`} className="text-sm font-medium">
                Release automatically
              </span>
              <span className="text-xs text-muted-foreground">
                Publishes a GitHub release and its tag after each finished goal, and when merged work has waited a week.
                Needs the GitHub sign-in that allows releases.
              </span>
            </div>
            <Switch
              aria-labelledby={`${id}-release`}
              checked={repository.autoRelease}
              disabled={pending}
              onCheckedChange={(autoRelease) =>
                void save(
                  () => setRepositoryAutoRelease(repository, autoRelease),
                  autoRelease ? "Releases will be published automatically." : "Automatic releases are off.",
                )
              }
            />
          </div>
        )}
        <Field label="When a job finishes" hint="Applies to attempts claimed from now on.">
          <Select
            value={deliveryOf(repository)}
            disabled={pending}
            onChange={(event) =>
              void save(() => setRepositoryDelivery(repository, event.target.value as DeliveryChoice), "Saved.")
            }
          >
            {Object.entries(deliveryLabels).map(([value, label]) => (
              <option key={value} value={value} disabled={value === "auto_merge" && repository.provider !== "github"}>
                {label}
                {value === "auto_merge" ? " (GitHub only)" : ""}
              </option>
            ))}
          </Select>
        </Field>
        <RepositoryLead repository={repository} disabled={pending} save={save} />
        <Field
          label="Checks before Review"
          hint={
            "One command per line, run in the job's checkout after the agent, for example npm ci then npm test. " +
            "Each must pass; a failure goes back to the agent twice before the job fails."
          }
        >
          <Textarea
            value={checks}
            disabled={pending}
            rows={3}
            className="min-h-20 font-mono text-xs"
            placeholder={"npm ci\nnpm test"}
            onChange={(event) => setChecks(event.target.value)}
          />
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          {checks !== saved && (
            <Button
              size="sm"
              disabled={pending || commands.length > 10 || commands.some((command) => command.length > 500)}
              onClick={() =>
                void save(
                  () => setRepositoryChecks(repository, commands),
                  commands.length
                    ? `Saved ${commands.length} check${commands.length === 1 ? "" : "s"}.`
                    : "Checks removed.",
                )
              }
            >
              Save checks
            </Button>
          )}
          {repository.enabled && (
            <Button size="sm" variant="outline" onClick={onOpen}>
              Open its work
            </Button>
          )}
          {message && (
            <span
              role={message.error ? "alert" : "status"}
              className={message.error ? "text-xs text-danger" : "text-xs text-muted-foreground"}
            >
              {message.text}
            </span>
          )}
        </div>
        <RepositoryChecklist repository={repository} />
        <RepositorySecrets repository={repository} />
        <RepositoryConnections repository={repository} />
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          {removing ? (
            <>
              <span className="w-full text-xs text-muted-foreground">
                Remove {repository.owner}/{repository.name}? Its finished jobs and goals are archived. Nothing changes
                on
                {repository.provider === "github" ? " GitHub" : " Bitbucket"}.
              </span>
              <Button
                size="sm"
                variant="outline"
                className="text-danger"
                disabled={pending}
                onClick={() => void save(() => removeRepository(repository), "Removed.")}
              >
                Yes, remove it
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setRemoving(false)}>
                Keep it
              </Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" className="text-danger" onClick={() => setRemoving(true)}>
              <Trash2 />
              Remove repository
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export function RepositoriesPage() {
  const { repositories, choose, selected } = useProject();
  const router = useRouter();
  const [adding, setAdding] = useState(false);

  // The sidebar's "+" links to #add-repository, also while this page is open.
  useEffect(() => {
    const check = () => {
      if (window.location.hash === "#add-repository") {
        setAdding(true);
        history.replaceState(null, "", window.location.pathname);
      }
    };

    check();
    window.addEventListener("hashchange", check);
    return () => window.removeEventListener("hashchange", check);
  }, []);

  // Once the list shows a newly added repository, select it so Work opens on it.
  const [justAdded, setJustAdded] = useState<{ owner: string; name: string } | null>(null);

  const [page, setPage] = useState(0);
  const sorted = [...repositories.items].sort((a, b) => `${a.owner}/${a.name}`.localeCompare(`${b.owner}/${b.name}`));
  const shown = paginate(sorted, page, pageSize);

  // Pages are in name order, so the whole list is needed before cutting it up.
  useEffect(() => {
    if (repositories.nextCursor && !repositories.loading && !repositories.error) {
      void repositories.loadMore();
    }
  }, [repositories.nextCursor, repositories.loading, repositories.error]);

  useEffect(() => {
    const match =
      justAdded && repositories.items.find((item) => item.owner === justAdded.owner && item.name === justAdded.name);

    if (match) {
      setJustAdded(null);
      setPage(Math.floor(sorted.indexOf(match) / pageSize));
      choose(match.id);
    }
  }, [justAdded, repositories.items]);

  return (
    <>
      <PageHeader
        title="Repositories"
        description="The repositories the factory works on. Each one has its own branch and delivery rule."
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={repositories.loading}
              onClick={() => void repositories.refresh()}
            >
              <RefreshCw />
              Refresh
            </Button>
            <Button size="sm" onClick={() => setAdding(true)}>
              <Plus />
              Add repository
            </Button>
          </>
        }
      />
      {repositories.error && (
        <p className="m-0 mb-4 text-sm text-danger" role="alert">
          Could not load repositories. {repositories.error}
        </p>
      )}
      {repositories.loaded && repositories.items.length === 0 && (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border p-10 text-center">
          <p className="m-0 text-sm text-muted-foreground">
            No repositories yet. Add one by pasting its GitHub or Bitbucket link.
          </p>
          <Button onClick={() => setAdding(true)}>
            <Plus />
            Add your first repository
          </Button>
        </div>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {shown.items.map((repository) => (
          <RepositoryCard
            key={repository.id}
            repository={repository}
            selected={selected?.id === repository.id}
            onChanged={() => void repositories.refresh()}
            onOpen={() => {
              choose(repository.id);
              router.push("/work");
            }}
          />
        ))}
      </div>
      <Pager page={shown.page} pages={shown.pages} onPage={setPage} />
      <AddRepositoryDialog
        open={adding}
        onOpenChange={setAdding}
        onAdded={(repository) => {
          setJustAdded(repository);
          void repositories.refresh();
        }}
      />
    </>
  );
}
