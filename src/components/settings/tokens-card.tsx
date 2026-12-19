"use client";

import { KeyRound } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import { claudeExpiry } from "../../secrets/expiry";
import { listTokens, removeToken, saveToken, type TokenStatus } from "../dashboard/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { useEnabledProviders } from "../worker-settings/enabled-providers";

// Signing in connects GitHub, so there is nothing to set up for it here, and Slack's two have a card of their own.
type ShownToken = "claude_oauth" | "codex_api_key" | "copilot_token" | "bitbucket_publish";
type SharedToken =
  | "cloudflare"
  | "expo"
  | "resend"
  | "app_store_connect_key"
  | "app_store_connect_key_id"
  | "app_store_connect_issuer"
  | "app_review_contact";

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

type RowLabel = { title: string; use: string; required?: boolean; commands?: string[] };

// Secrets every new app repository gets a copy of. The first two are needed before an app can be created.
const sharedLabels: Record<SharedToken, RowLabel> = {
  cloudflare: {
    title: "Cloudflare token",
    required: true,
    use: "An API token from your Cloudflare account with Workers, D1, R2 and DNS permissions only.",
  },
  expo: {
    title: "Expo token",
    required: true,
    use: "An access token from the access-token page of your Expo account.",
  },
  resend: {
    title: "Resend key",
    use: "An API key from the Resend dashboard. Apps send sign-in emails with it.",
  },
  app_store_connect_key: {
    title: "App Store Connect key",
    use:
      "The key file (.p8) entered as base64, from App Store Connect, Users and Access, Integrations. " +
      "Needs the Apple Developer Program.",
    commands: ["base64 -i AuthKey_XXXX.p8", "base64 -w0 AuthKey_XXXX.p8"],
  },
  app_store_connect_key_id: {
    title: "App Store Connect key ID",
    use: "The key's ID, shown beside it under Users and Access, Integrations in App Store Connect.",
  },
  app_store_connect_issuer: {
    title: "App Store Connect issuer ID",
    use: "The issuer ID, shown at the top of the same Integrations page in App Store Connect.",
  },
  app_review_contact: {
    title: "App Review contact",
    use:
      "Who Apple may call about a review, as JSON with firstName, lastName, phone and email. " +
      'For example {"firstName":"Ada","lastName":"Lovelace","phone":"+15550100","email":"you@example.com"}. ' +
      "The email in it is also shown on the app's support page, so use an address you're happy to publish.",
  },
};

type WatchToken = "cloudflare_read" | "expo_read";

// The factory's own read-only tokens. They are never copied to a repository and no agent sees them.
const watchLabels: Record<WatchToken, RowLabel> = {
  cloudflare_read: {
    title: "Cloudflare read token",
    use: "Account Analytics: Read and Workers Observability: Read, nothing else.",
  },
  expo_read: {
    title: "Expo read token",
    use: "A robot token with the Viewer role.",
  },
};

function TokenRow({ token, onChanged, label }: { token: TokenStatus; onChanged: () => void; label: RowLabel }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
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
        {label.required && <Badge tone="info">Required</Badge>}
        {token.source === "settings" && (
          <Badge tone="success">{token.hint ? `Saved, ends in ${token.hint}` : "Saved"}</Badge>
        )}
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
      {label.commands && (
        <p className="m-0 text-xs text-muted-foreground">
          To make the value, run <code className="font-mono">{label.commands[0]}</code> on a Mac or{" "}
          <code className="font-mono">{label.commands[1]}</code> on Linux, and paste what it prints.
        </p>
      )}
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
          <TokenRow key={token.name} token={token} onChanged={onChanged} label={labels[token.name]} />
        ))}
    </ul>
  );
}

/** The secrets every app gets a copy of, each with where to get it. Values are never shown. */
export function SharedSecretList({ tokens, onChanged }: { tokens: TokenStatus[]; onChanged: () => void }) {
  return (
    <section aria-label="Shared by every app" className="mt-6">
      <h3 className="m-0 text-sm font-semibold">Shared by every app</h3>
      <p className="m-0 text-xs text-muted-foreground">
        Copied to each new app's repository so its builds can deploy. No agent sees them.
      </p>
      <ul className="m-0 list-none p-0">
        {tokens
          .filter((token): token is TokenStatus & { name: SharedToken } => token.name in sharedLabels)
          .map((token) => (
            <TokenRow key={token.name} token={token} onChanged={onChanged} label={sharedLabels[token.name]} />
          ))}
      </ul>
    </section>
  );
}

/** The factory's read-only tokens for watching production, each with the exact permissions it needs. */
export function WatchTokenList({ tokens, onChanged }: { tokens: TokenStatus[]; onChanged: () => void }) {
  return (
    <section aria-label="Watching production" className="mt-6">
      <h3 className="m-0 text-sm font-semibold">Watching production</h3>
      <p className="m-0 text-xs text-muted-foreground">
        Read-only, for the factory's own checks. Never copied to a repository, and no agent sees them.
      </p>
      <ul className="m-0 list-none p-0">
        {tokens
          .filter((token): token is TokenStatus & { name: WatchToken } => token.name in watchLabels)
          .map((token) => (
            <TokenRow key={token.name} token={token} onChanged={onChanged} label={watchLabels[token.name]} />
          ))}
      </ul>
    </section>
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
        {tokens && <SharedSecretList tokens={tokens} onChanged={load} />}
        {tokens && <WatchTokenList tokens={tokens} onChanged={load} />}
      </CardContent>
    </Card>
  );
}
