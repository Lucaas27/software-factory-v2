"use client";

import { useState } from "react";
import type { Repository } from "../../repositories/model";
import { getRepositoryConnections, type RepositoryConnection, setRepositoryConnections } from "../dashboard/api";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";

type Choice = { connectionId: string; tools: string[] };

/** What is on once one connection's ticks change. Connections with nothing ticked are left out: that switches them off. */
export function choicesAfter(connections: RepositoryConnection[], id: string, tools: string[]): Choice[] {
  return connections
    .map((item) => ({ connectionId: item.id, tools: item.id === id ? tools : item.allowed }))
    .filter((choice) => choice.tools.length > 0);
}

export function ConnectionSwitches({
  connections,
  busy,
  onChange,
}: {
  connections: RepositoryConnection[];
  busy: boolean;
  onChange: (choices: Choice[]) => void;
}) {
  if (connections.length === 0) {
    return <p className="m-0 text-xs text-muted-foreground">No connections yet. Add one in Settings.</p>;
  }

  const change = (id: string, tools: string[]) => onChange(choicesAfter(connections, id, tools));

  return connections.map((item) => (
    <details key={item.id} className="rounded-md border border-border px-3 py-2" open={connections.length === 1}>
      <summary className="cursor-pointer break-all text-sm">
        <span className="font-medium">{item.name}</span>{" "}
        <span className="text-xs text-muted-foreground">
          {item.allowed.length} of {item.tools.length} on
        </span>
      </summary>
      {item.tools.length === 0 ? (
        <p className="mb-0 mt-2 text-xs text-muted-foreground">No tools. Refresh its tools in Settings.</p>
      ) : (
        <div className="mt-2 flex flex-col gap-2">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                change(item.id, [
                  ...new Set([...item.allowed, ...item.tools.filter((tool) => tool.readOnly).map((tool) => tool.name)]),
                ])
              }
            >
              Tick the reading tools
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => change(item.id, [])}>
              All off
            </Button>
          </div>
          {item.tools.map((tool) => (
            <div key={tool.name} className="flex items-start gap-2">
              <span className="min-w-0 flex-1">
                <span className="break-all font-mono text-xs">{tool.name}</span>
                {!tool.readOnly && <span className="ml-2 text-xs text-danger">may change things</span>}
                {tool.description && (
                  <span className="line-clamp-2 break-words text-xs text-muted-foreground">{tool.description}</span>
                )}
              </span>
              <Switch
                checked={item.allowed.includes(tool.name)}
                disabled={busy}
                aria-label={`Let jobs use ${tool.name} of ${item.name}`}
                onCheckedChange={(on) =>
                  change(item.id, on ? [...item.allowed, tool.name] : item.allowed.filter((name) => name !== tool.name))
                }
              />
            </div>
          ))}
        </div>
      )}
    </details>
  ));
}

/** Which tools jobs of this repository may use. All are off until ticked here. */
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
      onToggle={(event) =>
        event.target === event.currentTarget &&
        event.currentTarget.open &&
        void run(() => getRepositoryConnections(repository))
      }
    >
      <summary className="cursor-pointer font-medium">Connections</summary>
      <div className="mt-2 flex flex-col gap-2">
        <p className="m-0 text-xs text-muted-foreground">
          Claude jobs of this repository can use the tools ticked here. Applies to the next job.
        </p>
        {connections && (
          <ConnectionSwitches
            connections={connections}
            busy={busy}
            onChange={(choices) => void run(() => setRepositoryConnections(repository, choices))}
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
