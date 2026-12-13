"use client";

import { useState } from "react";
import type { Repository } from "../../repositories/model";
import { getRepositoryConnections, type RepositoryConnection, setRepositoryConnections } from "../dashboard/api";
import { Switch } from "../ui/switch";

export function ConnectionSwitches({
  connections,
  busy,
  onChange,
}: {
  connections: RepositoryConnection[];
  busy: boolean;
  onChange: (connectionIds: string[]) => void;
}) {
  if (connections.length === 0) {
    return <p className="m-0 text-xs text-muted-foreground">No connections yet. Add one in Settings.</p>;
  }

  return connections.map((item) => (
    <div key={item.id} className="flex items-center gap-2">
      <span className="min-w-0 flex-1 break-all text-sm">{item.name}</span>
      <Switch
        checked={item.on}
        disabled={busy}
        aria-label={`Let jobs read ${item.name}`}
        onCheckedChange={(on) =>
          onChange(connections.filter((other) => (other.id === item.id ? on : other.on)).map((other) => other.id))
        }
      />
    </div>
  ));
}

/** Which connections jobs of this repository may use. All are off until switched on here. */
export function RepositoryConnections({ repository }: { repository: Repository }) {
  const [connections, setConnections] = useState<RepositoryConnection[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function run(action: () => Promise<RepositoryConnection[]>) {
    setBusy(true);
    setFailure(null);

    try {
      setConnections(await action());
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details
      className="text-sm"
      onToggle={(event) => event.currentTarget.open && void run(() => getRepositoryConnections(repository))}
    >
      <summary className="cursor-pointer font-medium">Connections</summary>
      <div className="mt-2 flex flex-col gap-2">
        <p className="m-0 text-xs text-muted-foreground">
          Claude jobs of this repository can read what is switched on here. Applies to the next job.
        </p>
        {connections && (
          <ConnectionSwitches
            connections={connections}
            busy={busy}
            onChange={(ids) => void run(() => setRepositoryConnections(repository, ids))}
          />
        )}
        {failure && (
          <p role="alert" className="m-0 text-xs text-danger">
            {failure}
          </p>
        )}
      </div>
    </details>
  );
}
