"use client";

import { KeyRound } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import { claudeExpiry } from "../../secrets/expiry";
import { listTokens, removeToken, saveToken, type TokenName, type TokenStatus } from "../dashboard/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { useEnabledProviders } from "../worker-settings/enabled-providers";

// Signing in connects GitHub, so there is nothing to set up for it here, and Slack's two have a card of their own.
type ShownToken = Exclude<TokenName, "github_account" | "github_read" | "github_publish" | "slack_bot" | "slack_app">;

const labels: Record<ShownToken, { title: string; use: string }> = {
  claude_oauth: {
    title: "Claude token",
    use:
      "Lets Claude run jobs on your subscription. Run `claude setup-token` in a terminal and paste what it prints, " +
      "or run `npm run local -- login claude`, which does both.",
  },
  codex_api_key: {
    title: "Codex API key",
    use: "Only if you do not sign Codex in above. Jobs are billed to the key's OpenAI account.",
  },
  copilot_token: {
    title: "Copilot token",
    use: "Only if you do not sign Copilot in above: a fine-grained GitHub token with the Copilot Requests permission.",
  },
  bitbucket_publish: {
    title: "Bitbucket publish token",
    use: "The same for Bitbucket repositories.",
  },
};

function TokenRow({ token, onChanged }: { token: TokenStatus & { name: ShownToken }; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const label = labels[token.name];
  const expiry = claudeExpiry([token], Date.now());

  async function run(action: () => Promise<void>) {
    setPending(true);
    setMessage(null);

    try {
      await action();
      setValue("");
      setEditing(false);
      onChanged();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save the token.");
    } finally {
      setPending(false);
    }
  }

  return (
    <li className="flex flex-col gap-2 border-t border-border py-3 first:border-t-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{label.title}</span>
        {token.source === "settings" && <Badge tone="success">{`Saved, ends in ${token.hint}`}</Badge>}
        {token.source === null && <Badge tone="warning">Not set</Badge>}
        <span className="ml-auto flex gap-2">
          {!editing && (
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
              {token.source === "settings" ? "Replace" : "Add token"}
            </Button>
          )}
          {token.source === "settings" && !editing && (
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => void run(() => removeToken(token.name))}
            >
              Remove
            </Button>
          )}
        </span>
      </div>
      {expiry && (
        <p className={cn("m-0 text-xs", expiry.state === "ok" ? "text-muted-foreground" : "text-warning")}>
          {expiry.state === "expired" ? "Expired about" : "Expires about"}{" "}
          {new Date(expiry.expiresAt).toLocaleDateString()}.
        </p>
      )}
      <p className="m-0 text-xs text-muted-foreground">{label.use}</p>
      {editing && (
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void run(() => saveToken(token.name, value));
          }}
        >
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            aria-label={label.title}
            placeholder="Paste the token"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            className="h-8 min-w-64 flex-1 rounded-md border border-input bg-background px-2 font-mono text-xs"
          />
          <Button size="sm" type="submit" disabled={pending || value.trim().length < 8}>
            Save
          </Button>
          <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </form>
      )}
      {message && (
        <p role="status" className="m-0 text-xs text-danger">
          {message}
        </p>
      )}
    </li>
  );
}

/** A warning shown outside Settings while the Claude token is about to expire, or has. */
export function ClaudeExpiryNotice({ tokens, now = Date.now() }: { tokens: TokenStatus[]; now?: number }) {
  const expiry = claudeExpiry(tokens, now);

  if (!expiry || expiry.state === "ok") {
    return null;
  }

  return (
    <p role="alert" className="m-0 mb-4 rounded-md border border-warning/50 bg-card p-3 text-sm">
      {expiry.state === "expired"
        ? "The Claude token has probably expired, so Claude jobs will fail."
        : `The Claude token expires in about ${expiry.daysLeft} day${expiry.daysLeft === 1 ? "" : "s"}.`}{" "}
      <a href="/settings#tokens" className="text-primary">
        Replace it in Settings
      </a>
    </p>
  );
}

const tokenAgents: Partial<Record<ShownToken, string>> = {
  claude_oauth: "claude",
  codex_api_key: "codex",
  copilot_token: "copilot",
};

/** Tokens of an agent that is switched off are left out. `enabled` is null until that is known. */
export function TokenList({
  tokens,
  onChanged,
  enabled = null,
}: {
  tokens: TokenStatus[];
  onChanged: () => void;
  enabled?: readonly string[] | null;
}) {
  return (
    <ul className="m-0 list-none p-0">
      {tokens
        .filter((token): token is TokenStatus & { name: ShownToken } => token.name in labels)
        .filter((token) => {
          const agent = tokenAgents[token.name];

          return !agent || enabled === null || enabled.includes(agent);
        })
        .map((token) => (
          <TokenRow key={token.name} token={token} onChanged={onChanged} />
        ))}
    </ul>
  );
}

// The factory's connections: Claude, GitHub and Bitbucket.
export function TokensCard() {
  const [tokens, setTokens] = useState<TokenStatus[] | null>(null);
  const enabled = useEnabledProviders();
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    listTokens().then(setTokens, (reason: unknown) => {
      setError(reason instanceof Error ? reason.message : "Could not load tokens.");
    });
  }, []);

  useEffect(load, [load]);

  return (
    <Card id="tokens">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound aria-hidden /> Tokens
        </CardTitle>
        <p className="m-0 text-xs text-muted-foreground">
          Stored encrypted on this server and never shown again. Only Claude receives the Claude token; no agent
          receives the GitHub or Bitbucket ones.
        </p>
      </CardHeader>
      <CardContent>
        {error && (
          <p role="status" className="m-0 text-sm text-danger">
            {error}
          </p>
        )}
        {!tokens && !error && <p className="m-0 text-sm text-muted-foreground">Loading…</p>}
        {tokens && <TokenList tokens={tokens} onChanged={load} enabled={enabled} />}
      </CardContent>
    </Card>
  );
}
