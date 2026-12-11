"use client";

import { ExternalLink } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { Repository } from "../../repositories/model";
import { getReleases, publishRelease, type ReleaseOverview } from "../dashboard/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Markdown } from "../ui/markdown";

/** Cut a release from the jobs merged since the last one: version, notes, and a GitHub release with its tag. */
export function ReleaseDialog({
  repository,
  open,
  onOpenChange,
}: {
  repository: Repository;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [overview, setOverview] = useState<ReleaseOverview | null>(null);
  const [major, setMajor] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setOverview(await getReleases(repository.id));
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : "The releases could not be read.");
    }
  }, [repository.id]);

  useEffect(() => {
    if (open) {
      setOverview(null);
      setMessage(null);
      setMajor(false);
      void load();
    }
  }, [open, load]);

  async function publish() {
    setPending(true);
    setMessage(null);

    try {
      const release = await publishRelease(repository.id, major);
      setMessage(`Published v${release.version}.`);
      await load();
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : "The release could not be published.");
    } finally {
      setPending(false);
    }
  }

  const unconfirmed = overview?.candidates.filter((item) => !item.merged).length ?? 0;

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            Release {repository.owner}/{repository.name}
          </DialogTitle>
          <DialogDescription>
            The version follows the merged jobs: a feature raises the minor version, a fix the patch version. Publishing
            creates a GitHub release and its tag on {repository.defaultBranch}.
          </DialogDescription>
        </DialogHeader>
        {!overview && !message && (
          <p role="status" className="m-0 text-sm text-muted-foreground">
            Loading…
          </p>
        )}
        {overview && (
          <div className="flex flex-col gap-4">
            {overview.next ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-lg font-semibold">
                    v{major && overview.next.bump !== "major" ? majorOf(overview) : overview.next.version}
                  </span>
                  <Badge tone="info">{major ? "major" : overview.next.bump}</Badge>
                  <span className="text-sm text-muted-foreground">
                    {overview.candidates.length} job{overview.candidates.length === 1 ? "" : "s"} since
                    {overview.history[0] ? ` v${overview.history[0].version}` : " the start"}
                  </span>
                </div>
                {unconfirmed > 0 && (
                  <p className="m-0 text-sm text-muted-foreground">
                    {unconfirmed} pull request{unconfirmed === 1 ? " was" : "s were"} not merged by the factory. Each
                    one is checked with GitHub when you publish, and left out if it isn't merged.
                  </p>
                )}
                <Markdown className="max-h-64 overflow-auto rounded-md border border-border p-3 text-xs">
                  {overview.next.notes}
                </Markdown>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={major} onChange={(event) => setMajor(event.target.checked)} />
                  Make it a major version (breaking changes)
                </label>
              </>
            ) : (
              <p className="m-0 text-sm text-muted-foreground">
                Nothing to release: no finished feature or fix with a pull request since the last release.
              </p>
            )}
            {!overview.canPublish && (
              <p className="m-0 text-sm text-warning">
                {repository.provider === "github"
                  ? "Sign out and sign in with GitHub again to publish releases."
                  : "Releases can only be published to GitHub for now."}
              </p>
            )}
            {overview.history.length > 0 && (
              <section aria-labelledby="release-history">
                <h3 id="release-history" className="m-0 mb-2 text-sm font-semibold">
                  Earlier releases
                </h3>
                <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
                  {overview.history.map((release) => (
                    <li key={release.id} className="flex items-center gap-2">
                      <span className="font-mono">v{release.version}</span>
                      <span className="text-muted-foreground">{new Date(release.createdAt).toLocaleDateString()}</span>
                      {release.url && (
                        <a
                          href={release.url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1"
                        >
                          GitHub
                          <ExternalLink className="size-3" aria-hidden />
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
        {message && (
          <p role="status" className="m-0 text-sm">
            {message}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button disabled={pending || !overview?.next || !overview.canPublish} onClick={() => void publish()}>
            {pending ? "Publishing…" : "Publish release"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function majorOf(overview: ReleaseOverview): string {
  const last = overview.history[0]?.version;
  const major = last ? Number(last.split(".")[0]) + 1 : 1;
  return `${major}.0.0`;
}
