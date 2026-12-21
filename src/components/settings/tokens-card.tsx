"use client";

import { Contact, KeyRound } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import { claudeExpiry } from "../../secrets/expiry";
import { listTokens, removeToken, saveToken, type TokenStatus } from "../dashboard/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { useEnabledProviders } from "../worker-settings/enabled-providers";
import { appStoreKeyValue, type ReviewContact, reviewContactValue } from "./apple-values";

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

// `form` picks how a value is entered: a few lines for the Apple key, four fields for the review contact.
type RowLabel = { title: string; use: string; required?: boolean; form?: "key" | "contact" };

// Secrets every new app repository gets a copy of. The first two are needed before an app can be created.
const sharedLabels: Record<SharedToken, RowLabel> = {
  cloudflare: {
    title: "Cloudflare token",
    required: true,
    use:
      "An API token from your Cloudflare account with Workers, D1, R2 and DNS permissions, and Account Analytics: " +
      "Read and Workers Observability: Read, which the factory uses to watch production.",
  },
  expo: {
    title: "Expo token",
    required: true,
    use:
      "An access token from the access-token page of your Expo account. Expo builds the phone app with it, and the " +
      "factory also reads usage with it.",
  },
  resend: {
    title: "Resend key",
    use: "An API key from the Resend dashboard. Apps send sign-in emails with it.",
  },
  app_store_connect_key: {
    title: "App Store Connect key",
    form: "key",
    use:
      "The key file you download once from App Store Connect, under Users and Access, Integrations. " +
      "Open the .p8 file in a text editor and paste all of it, including the BEGIN and END lines. " +
      "Needs the Apple Developer Program.",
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
    form: "contact",
    use:
      "Who Apple may call about a review. The email is also shown on the app's support page, " +
      "so use an address you're happy to publish.",
  },
};

// Only needed to submit an app to the App Store, so they are set apart from the ones every app needs. The review
// contact is stored and copied like them, but it is details about you, not a key, so it has a card of its own.
const appleNames: readonly SharedToken[] = [
  "app_store_connect_key",
  "app_store_connect_key_id",
  "app_store_connect_issuer",
];

const contactFields: { key: keyof ReviewContact; text: string; hint: string; type: string }[] = [
  { key: "firstName", text: "First name", hint: "First name", type: "text" },
  { key: "lastName", text: "Last name", hint: "Last name", type: "text" },
  { key: "phone", text: "Phone", hint: "Phone, with country code (+44…)", type: "tel" },
  { key: "email", text: "Email", hint: "Email", type: "email" },
];

function TokenRow({ token, onChanged, label }: { token: TokenStatus; onChanged: () => void; label: RowLabel }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [contact, setContact] = useState<ReviewContact>({ firstName: "", lastName: "", phone: "", email: "" });
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const expiry = claudeExpiry([token], Date.now());

  async function run(action: () => Promise<void>) {
    setPending(true);
    setMessage(null);

    try {
      await action();
      setValue("");
      setContact({ firstName: "", lastName: "", phone: "", email: "" });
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
              {token.source === "settings" ? "Replace" : label.form === "contact" ? "Add" : "Add token"}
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
      <p className="m-0 break-words text-xs text-muted-foreground">{label.use}</p>
      {editing && label.form === "contact" && (
        <form
          className="grid gap-2 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            const json = reviewContactValue(contact);

            if (json) void run(() => saveToken(token.name, json));
          }}
        >
          {contactFields.map(({ key, text, type, hint }) => (
            <input
              key={key}
              type={type}
              autoComplete="off"
              aria-label={text}
              placeholder={hint}
              value={contact[key]}
              onChange={(event) => setContact({ ...contact, [key]: event.target.value })}
              className="h-8 min-w-0 rounded-md border border-input bg-background px-2 text-xs"
            />
          ))}
          <span className="flex gap-2 sm:col-span-2">
            <Button size="sm" type="submit" disabled={pending || reviewContactValue(contact) === null}>
              Save
            </Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </span>
        </form>
      )}
      {editing && label.form !== "contact" && (
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void run(() => saveToken(token.name, label.form === "key" ? appStoreKeyValue(value) : value));
          }}
        >
          {label.form === "key" ? (
            // A one-line box would join the lines of the file. The text is masked like a password.
            <textarea
              autoComplete="off"
              spellCheck={false}
              aria-label={label.title}
              placeholder="Paste the contents of the .p8 file"
              rows={4}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              style={{ WebkitTextSecurity: "disc" } as React.CSSProperties}
              className="min-w-0 flex-1 basis-64 rounded-md border border-input bg-background px-2 py-1 font-mono text-xs"
            />
          ) : (
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              aria-label={label.title}
              placeholder="Paste the token"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              className="h-8 min-w-0 flex-1 basis-64 rounded-md border border-input bg-background px-2 font-mono text-xs"
            />
          )}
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
  const shared = tokens.filter(
    (token): token is TokenStatus & { name: SharedToken } =>
      token.name in sharedLabels && token.name !== "app_review_contact",
  );
  const apple = shared.filter((token) => appleNames.includes(token.name));
  const others = shared.filter((token) => !appleNames.includes(token.name));

  return (
    <section aria-label="Shared by every app" className="mt-6">
      <h3 className="m-0 text-sm font-semibold">Shared by every app</h3>
      <p className="m-0 text-xs text-muted-foreground">
        Copied to each new app's repository so its builds can deploy. No agent sees them.
      </p>
      <ul className="m-0 list-none p-0">
        {others.map((token) => (
          <TokenRow key={token.name} token={token} onChanged={onChanged} label={sharedLabels[token.name]} />
        ))}
      </ul>
      {apple.length > 0 && (
        <section aria-label="App Store" className="mt-4">
          <h4 className="m-0 text-sm font-semibold">App Store (phone apps only)</h4>
          <p className="m-0 text-xs text-muted-foreground">
            Optional, and only for the iPhone app. Needed to submit it to Apple; the three go together, with the review
            contact in its own card below. Web apps never use them.
          </p>
          <ul className="m-0 list-none p-0">
            {apple.map((token) => (
              <TokenRow key={token.name} token={token} onChanged={onChanged} label={sharedLabels[token.name]} />
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

/** The App Review contact row alone, for its own card. */
export function ReviewContactSection({ tokens, onChanged }: { tokens: TokenStatus[]; onChanged: () => void }) {
  const contact = tokens.find((token) => token.name === "app_review_contact");

  return contact ? (
    <ul className="m-0 list-none p-0">
      <TokenRow token={contact} onChanged={onChanged} label={sharedLabels.app_review_contact} />
    </ul>
  ) : null;
}

/** Who Apple contacts about an App Store review. Stored and copied to apps like a shared secret, shown apart. */
export function ReviewContactCard() {
  const [tokens, setTokens] = useState<TokenStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    listTokens().then(setTokens, (reason: unknown) => {
      setError(reason instanceof Error ? reason.message : "Could not load the contact.");
    });
  }, []);

  useEffect(load, [load]);

  return (
    <Card id="review-contact">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Contact aria-hidden /> App Review contact
        </CardTitle>
        <p className="m-0 text-xs text-muted-foreground">
          Phone apps only. Apple needs it to review the iPhone app; web apps never use it. The phone and name go only to
          Apple.
        </p>
      </CardHeader>
      <CardContent>
        {error && (
          <p role="status" className="m-0 text-sm text-danger">
            {error}
          </p>
        )}
        {!tokens && !error && <p className="m-0 text-sm text-muted-foreground">Loading…</p>}
        {tokens && <ReviewContactSection tokens={tokens} onChanged={load} />}
      </CardContent>
    </Card>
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
      </CardContent>
    </Card>
  );
}
