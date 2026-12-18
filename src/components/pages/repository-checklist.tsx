"use client";

import { useState } from "react";
import type { Repository } from "../../repositories/model";
import { DashboardApiError, getRepositoryChecklist, type SetupChecklistItem } from "../dashboard/api";
import { Button } from "../ui/button";

const stateWords: Record<SetupChecklistItem["state"], string> = {
  done: "Done",
  owner: "Needs you",
  factory: "Factory",
  failed: "Failed",
};

/** What an app repository still needs before it can go to production, checked against GitHub when opened. */
export function RepositoryChecklist({ repository }: { repository: Repository }) {
  const [items, setItems] = useState<SetupChecklistItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function load() {
    setBusy(true);
    setMessage(null);

    try {
      setItems(await getRepositoryChecklist(repository));
    } catch (reason) {
      setItems(null);
      setMessage(
        reason instanceof DashboardApiError && reason.status === 404
          ? "Only a repository started from the app template has a setup checklist."
          : reason instanceof Error
            ? reason.message
            : "Could not read the checklist.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="text-sm" onToggle={(event) => event.currentTarget.open && items === null && void load()}>
      <summary className="cursor-pointer font-medium">Setup</summary>
      <div className="mt-2 flex flex-col gap-2">
        <p className="m-0 text-xs text-muted-foreground">
          What this app still needs before production, checked against GitHub each time it is opened.
        </p>
        {busy && items === null && <p className="m-0 text-xs text-muted-foreground">Checking GitHub…</p>}
        {items?.map((entry) => (
          <div key={entry.item} className="flex flex-col text-xs">
            <span>
              <span className={entry.state === "failed" ? "font-medium text-danger" : "font-medium"}>
                {stateWords[entry.state]}
              </span>
              {": "}
              {entry.item}
            </span>
            {entry.detail && <span className="text-muted-foreground">{entry.detail}</span>}
          </div>
        ))}
        {message && (
          <p role="alert" className="m-0 text-xs text-danger">
            {message}
          </p>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          disabled={busy}
          onClick={() => void load()}
        >
          Check again
        </Button>
      </div>
    </details>
  );
}
