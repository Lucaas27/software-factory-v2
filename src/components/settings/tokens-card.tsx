"use client";

import { KeyRound } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { listTokens, removeToken, saveToken, type TokenName, type TokenStatus } from "../dashboard/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";

const labels: Record<TokenName, { title: string; use: string }> = {
  claude_oauth: {
    title: "Claude token",
    use: "Lets Claude run jobs on your subscription. Run `claude setup-token` in a terminal and paste what it prints, "
      + "or run `npm run local -- login claude`, which does both.",
  },
  github_account: {
    title: "GitHub account",
    use: "Filled in when you sign in with GitHub, and covers the two GitHub tokens below. It can read and write every "
      + "repository you can. If you were already signed in, sign out and in again.",
  },
  github_read: {
    title: "GitHub read token",
    use: "Lists open issues so you can import them as jobs. Read-only access to issues is enough.",
  },
  github_publish: {
    title: "GitHub publish token",
    use: "Downloads private repositories, pushes job branches and opens pull requests. "
      + "Needs read and write on contents and pull requests.",
  },
  bitbucket_publish: {
    title: "Bitbucket publish token",
    use: "The same for Bitbucket repositories.",
  },
};

function TokenRow({ token, signedIn, onChanged }: { token: TokenStatus; signedIn: boolean; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const label = labels[token.name];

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
        {token.source === "environment" && <Badge tone="info">Set in environment</Badge>}
        {token.source === "settings" && <Badge tone="success">Saved, ends in {token.hint}</Badge>}
        {token.source === "sign-in" && <Badge tone="success">From your GitHub sign-in</Badge>}
        {token.source === null && <Badge tone="warning">Not set</Badge>}
        <span className="ml-auto flex gap-2">
          {/* The account is connected by signing in, never by pasting. */}
          {!editing && token.name !== "github_account" && (
            <Button size="sm" variant={token.source ? "outline" : "default"} onClick={() => setEditing(true)}>
              {token.source === "settings" ? "Replace" : "Add token"}
            </Button>
          )}
          {token.source === "settings" && !editing && (
            <Button
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => void run(() => removeToken(token.name))}
            >
              Remove
            </Button>
          )}
        </span>
      </div>
      <p className="m-0 text-xs text-muted-foreground">
        {label.use}
        {token.source === "environment" && ` ${token.variable} wins over a token saved here.`}
        {signedIn && token.source === "settings" && (token.name === "github_read" || token.name === "github_publish")
          && " This saved token is used instead of your sign-in; remove it to use the sign-in."}
      </p>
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
          <Button size="sm" type="submit" disabled={pending || value.trim().length < 8}>Save</Button>
          <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(false)}>Cancel</Button>
        </form>
      )}
      {message && <p role="status" className="m-0 text-xs text-danger">{message}</p>}
    </li>
  );
}

// Tokens the factory uses for GitHub and Bitbucket, entered here instead of in environment variables.
export function TokensCard() {
  const [tokens, setTokens] = useState<TokenStatus[] | null>(null);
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
        <CardTitle className="flex items-center gap-2"><KeyRound aria-hidden /> Tokens</CardTitle>
        <p className="m-0 text-xs text-muted-foreground">
          Stored encrypted on this server and never shown again. Only Claude receives the Claude token; no agent
          receives the GitHub or Bitbucket ones.
        </p>
      </CardHeader>
      <CardContent>
        {error && <p role="status" className="m-0 text-sm text-danger">{error}</p>}
        {!tokens && !error && <p className="m-0 text-sm text-muted-foreground">Loading…</p>}
        {tokens && (
          <ul className="m-0 list-none p-0">
            {tokens.map((token) => (
              <TokenRow
                key={token.name}
                token={token}
                signedIn={tokens.some((item) => item.name === "github_account" && item.source !== null)}
                onChanged={load}
              />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
