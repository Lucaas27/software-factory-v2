"use client";

import { Plug } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { Connection } from "../../storage/connections";
import {
  addConnection,
  listConnections,
  refreshConnectionTools,
  removeConnection,
  type SignInStart,
  setConnectionChanges,
  startConnectionSignIn,
} from "../dashboard/api";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Field, Input } from "../ui/field";
import { Switch } from "../ui/switch";

const presets = [
  { label: "Supabase", name: "supabase", url: "https://mcp.supabase.com/mcp?project_ref=" },
  { label: "Cloudflare", name: "cloudflare", url: "https://mcp.cloudflare.com/mcp" },
];

const outcomes = {
  done: { text: "Signed in.", error: false },
  failed: { text: "The sign-in did not finish. Press Sign in to try again.", error: true },
  unlisted: { text: "Signed in, but the tools could not be read. Press Refresh tools.", error: true },
};

/** What to say when a service has sent the person back here. */
export function signInOutcome(search: string): { text: string; error: boolean } | null {
  const outcome = new URLSearchParams(search).get("signin");

  return outcome === "done" || outcome === "failed" || outcome === "unlisted" ? outcomes[outcome] : null;
}

// Endings under which each name belongs to someone else. Not every one there is: this only decides a warning.
const sharedEndings = new Set([
  "github.io",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "workers.dev",
  "herokuapp.com",
  "azurewebsites.net",
  "amazonaws.com",
  "cloudfront.net",
  "run.app",
  "web.app",
  "fly.dev",
  "onrender.com",
]);

/** The part of a host that one owner holds: the last two names, or three under a shared ending such as `co.uk`. */
function site(host: string): string {
  const names = host.split(".");
  const [second = "", top = ""] = names.slice(-2);
  const shared =
    sharedEndings.has(`${second}.${top}`) || (top.length === 2 && /^(co|com|org|net|gov|ac|edu)$/.test(second));

  return names.slice(shared ? -3 : -2).join(".");
}

/** Whether the page to sign in at seems to belong to someone other than the server. Only ever a warning. */
export function differentSites(at: string, server: string): boolean {
  return site(at) !== site(server);
}

/** An action answers with what went wrong short of failing, or nothing. */
type Run = (action: () => Promise<unknown>, done: string) => void;

export function ConnectionRow({ item, busy, run }: { item: Connection; busy: boolean; run: Run }) {
  const [removing, setRemoving] = useState(false);
  const [leaving, setLeaving] = useState<SignInStart | null>(null);
  const signIn =
    item.auth === "oauth" ? "signed in by browser" : item.auth === "token" ? `token ends in ${item.hint}` : "no token";
  const count = `${item.tools.length} ${item.tools.length === 1 ? "tool" : "tools"}`;

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border px-3 py-2 text-sm">
      <span className="break-words [overflow-wrap:anywhere]">
        <span className="font-medium">{item.name}</span>{" "}
        <span className="text-xs text-muted-foreground">
          {item.url}, {signIn}, {count}
        </span>
      </span>
      {item.signInNeeded && (
        <p role="alert" className="m-0 text-xs text-danger">
          The service ended the sign-in. Sign in again.
        </p>
      )}
      {leaving && (
        // The server names where to sign in, so the person sees both before going.
        <div className="flex flex-col gap-2 text-xs">
          <p className="m-0 break-words [overflow-wrap:anywhere]">
            You will sign in at <span className="font-medium">{leaving.at}</span>, and the access goes to{" "}
            <span className="font-medium">{leaving.server}</span>. Continue only if you expect both.
          </p>
          {differentSites(leaving.at, leaving.server) && (
            <p role="alert" className="m-0 text-danger">
              These are two different sites. Continue only if you know the server uses that one to sign you in.
            </p>
          )}
          <div className="flex gap-2">
            <Button size="sm" onClick={() => window.location.assign(leaving.url)}>
              Continue
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setLeaving(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {item.supabase && (
        <div className="flex items-center gap-2 text-xs">
          <Switch
            checked={item.allowChanges}
            disabled={busy}
            aria-label={`Allow changes through ${item.name}`}
            onCheckedChange={(allow) =>
              run(
                () => setConnectionChanges(item.id, allow),
                allow
                  ? `Changes are allowed. Its tools are now off: tick them again for each repository.${
                      item.auth === "oauth" ? " Press Sign in again so your sign-in covers changes." : ""
                    }`
                  : item.auth === "oauth"
                    ? "Reading only again. The browser sign-in could make changes, so it was removed: press Sign in."
                    : "Reading only again.",
              )
            }
          />
          Allow changes (turns its tools off in every repository until ticked again)
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => run(() => refreshConnectionTools(item.id), `Read the tools of ${item.name}.`)}
        >
          Refresh tools
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() =>
            run(async () => {
              setLeaving(await startConnectionSignIn(item.id));
            }, "")
          }
        >
          {item.auth === "oauth" ? "Sign in again" : "Sign in"}
        </Button>
        {removing ? (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setRemoving(false);
                run(() => removeConnection(item.id), `Removed ${item.name}.`);
              }}
            >
              Remove {item.name}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setRemoving(false)}>
              Keep
            </Button>
          </>
        ) : (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setRemoving(true)}>
            Remove
          </Button>
        )}
      </div>
    </div>
  );
}

/** Outside services jobs may use through the factory. A token is stored encrypted and never shown again. */
export function ConnectionsCard() {
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const loading = busy || connections === null;

  const failed = useCallback((reason: unknown) => {
    setMessage({ text: reason instanceof Error ? reason.message : "Could not save.", error: true });
  }, []);

  useEffect(() => {
    const outcome = signInOutcome(window.location.search);

    if (outcome) {
      setMessage(outcome);
      window.history.replaceState(null, "", window.location.pathname);
    }

    listConnections().then(setConnections, failed);
  }, [failed]);

  const run: Run = async (action, done) => {
    setBusy(true);
    setMessage(null);

    try {
      const warning = await action();
      setConnections(await listConnections());
      setMessage(
        typeof warning === "string"
          ? { text: `Saved, but its tools could not be read: ${warning}.`, error: true }
          : done
            ? { text: done, error: false }
            : null,
      );
    } catch (reason) {
      failed(reason);
    } finally {
      setBusy(false);
    }
  };

  function add(event: FormEvent) {
    event.preventDefault();
    run(async () => {
      const secret = token.trim();
      const warning = await addConnection({ name: name.trim(), url: url.trim(), ...(secret ? { token: secret } : {}) });
      setName("");
      setUrl("");
      setToken("");
      return warning;
    }, "Saved. Tick its tools for a repository on the Repositories page.");
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Plug className="size-4" aria-hidden />
          Connections
        </CardTitle>
        <p className="m-0 text-xs text-muted-foreground">
          Lets Claude jobs use outside services. The factory keeps the token and makes the calls; the job never sees it.
          Nothing can be used until you tick tools for a repository. A ticked tool may change things, so give the token
          only the access jobs need. A job can read whatever its tools can: use a development project, not production.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {connections?.map((item) => (
          <ConnectionRow key={item.id} item={item} busy={busy} run={run} />
        ))}
        <form className="flex flex-col gap-3" onSubmit={add}>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            Fill in for
            {presets.map((preset) => (
              <Button
                key={preset.label}
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setName(preset.name);
                  setUrl(preset.url);
                }}
              >
                {preset.label}
              </Button>
            ))}
          </div>
          <Field label="Name" hint="Lowercase letters, numbers and dashes. The agent sees it.">
            <Input
              required
              value={name}
              disabled={loading}
              pattern="[a-z][a-z0-9\-]{0,30}"
              autoCapitalize="none"
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <Field
            label="Address"
            hint="The server's https address. For Supabase, end it with your project reference, from Project Settings, General. Do not put a key in it: use the token box."
          >
            <Input
              required
              type="url"
              value={url}
              disabled={loading}
              placeholder="https://mcp.example.com/mcp"
              autoComplete="off"
              autoCapitalize="none"
              className="font-mono text-xs"
              onChange={(event) => setUrl(event.target.value)}
            />
          </Field>
          <Field
            label="Access token (if you use one)"
            hint="Sent as a Bearer token. Leave it empty to press Sign in after adding, if the server offers that."
          >
            <Input
              type="password"
              value={token}
              disabled={loading}
              autoComplete="off"
              onChange={(event) => setToken(event.target.value)}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={loading || !name || !url}>
              Add connection
            </Button>
            {message && (
              <span
                role={message.error ? "alert" : "status"}
                className={message.error ? "text-xs text-danger" : "text-xs text-muted-foreground"}
              >
                {message.text}
              </span>
            )}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
