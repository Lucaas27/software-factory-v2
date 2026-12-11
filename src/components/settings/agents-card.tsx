"use client";

import { Bot } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { type AgentConnection, cancelAgentSignIn, listAgents, signInAgent, signOutAgent } from "../dashboard/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { useEnabledProviders } from "../worker-settings/enabled-providers";

const names = { claude: "Claude", codex: "Codex", copilot: "Copilot" };
const hints: Record<AgentConnection["provider"], string> = {
  claude: "Connect it with the Claude token below.",
  codex:
    "Uses your ChatGPT plan. First turn on device code sign-in in ChatGPT, under Settings, Security. Or save an " +
    "API key below.",
  copilot: "Uses your Copilot subscription. Or save a fine-grained token with the Copilot Requests permission below.",
};

/** Why a queued job is not starting, when that is because its agent is not connected. */
export function waitingForAgent(
  job: { state: string; provider: AgentConnection["provider"] },
  agents: readonly AgentConnection[],
): string | null {
  const agent = agents.find((item) => item.provider === job.provider);

  return job.state === "queued" && agent && !agent.ready ? `Waiting: connect ${names[job.provider]} in Settings` : null;
}

export function AgentsView({
  agents,
  busy,
  onSignIn,
  onCancel,
  onSignOut,
}: {
  agents: readonly AgentConnection[];
  busy?: string | null;
  onSignIn: (provider: AgentConnection["provider"]) => void;
  onCancel: (provider: AgentConnection["provider"]) => void;
  onSignOut: (provider: AgentConnection["provider"]) => void;
}) {
  return (
    <ul className="m-0 list-none p-0">
      {agents.map((agent) => (
        <li key={agent.provider} className="flex flex-col gap-2 border-t border-border py-3 first:border-t-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{names[agent.provider]}</span>
            {!agent.installed ? (
              <Badge tone="danger">Not installed</Badge>
            ) : agent.ready ? (
              <Badge tone="success">{agent.method === "token" ? "Using a saved token" : "Signed in"}</Badge>
            ) : (
              <Badge tone="warning">Not connected</Badge>
            )}
            <span className="ml-auto flex gap-2">
              {agent.canSignIn && agent.installed && !agent.ready && !agent.pending && (
                <Button size="sm" disabled={busy === agent.provider} onClick={() => onSignIn(agent.provider)}>
                  {busy === agent.provider ? "Starting…" : "Sign in"}
                </Button>
              )}
              {agent.method === "sign-in" && (
                <Button size="sm" variant="ghost" onClick={() => onSignOut(agent.provider)}>
                  Sign out
                </Button>
              )}
            </span>
          </div>
          {agent.pending && (
            <div className="flex flex-col gap-2 rounded-md border border-primary/50 p-3 text-sm">
              <span>
                1. Open{" "}
                <a href={agent.pending.url} target="_blank" rel="noreferrer">
                  {agent.pending.url}
                </a>
              </span>
              <span>2. Enter this code</span>
              <code className="select-all text-center font-mono text-2xl tracking-widest">{agent.pending.code}</code>
              <span className="text-xs text-muted-foreground">
                This page updates by itself. Only enter a code you asked for here.
              </span>
              <Button size="sm" variant="outline" className="self-start" onClick={() => onCancel(agent.provider)}>
                Cancel
              </Button>
            </div>
          )}
          {agent.error && (
            <p role="alert" className="m-0 text-sm text-danger">
              {agent.error}
            </p>
          )}
          {!agent.ready && <p className="m-0 text-sm text-muted-foreground">{hints[agent.provider]}</p>}
        </li>
      ))}
    </ul>
  );
}

/** The connections, read again every few seconds while a sign-in is waiting. */
export function useAgents() {
  const [agents, setAgents] = useState<AgentConnection[]>([]);
  const refresh = useCallback(() => listAgents().then(setAgents, () => {}), []);
  const waiting = agents.some((agent) => agent.pending);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), waiting ? 3_000 : 30_000);

    return () => window.clearInterval(timer);
  }, [refresh, waiting]);

  return { agents, refresh };
}

export function AgentsCard() {
  const { agents: all, refresh } = useAgents();
  const enabled = useEnabledProviders();
  const agents = all.filter((agent) => enabled === null || (enabled as string[]).includes(agent.provider));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(provider: string, action: () => Promise<void>) {
    setBusy(provider);
    setError(null);

    try {
      await action();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "That did not work. Try again.");
    } finally {
      await refresh();
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Bot className="size-4" aria-hidden />
          Agents
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {error && (
          <p role="alert" className="m-0 text-sm text-danger">
            {error}
          </p>
        )}
        <AgentsView
          agents={agents}
          busy={busy}
          onSignIn={(provider) => void run(provider, () => signInAgent(provider))}
          onCancel={(provider) => void run(provider, () => cancelAgentSignIn(provider))}
          onSignOut={(provider) => void run(provider, () => signOutAgent(provider))}
        />
      </CardContent>
    </Card>
  );
}
