"use client";

import { Plug } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { Connection } from "../../storage/connections";
import {
  addConnection,
  listConnections,
  refreshConnectionTools,
  removeConnection,
  setConnectionChanges,
} from "../dashboard/api";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Field, Input, Select } from "../ui/field";
import { Switch } from "../ui/switch";

/** An action answers with what went wrong short of failing, or nothing. */
type Run = (action: () => Promise<unknown>, done: string) => void;

export function ConnectionRow({ item, busy, run }: { item: Connection; busy: boolean; run: Run }) {
  const [removing, setRemoving] = useState(false);
  const where = item.kind === "supabase" ? `project ${item.projectRef}` : item.url;
  const signIn = item.auth === "token" ? `token ends in ${item.hint}` : "no token";
  const count = `${item.tools.length} ${item.tools.length === 1 ? "tool" : "tools"}`;

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border px-3 py-2 text-sm">
      <span className="break-words [overflow-wrap:anywhere]">
        <span className="font-medium">{item.name}</span>{" "}
        <span className="text-xs text-muted-foreground">
          {where}, {signIn}, {count}
        </span>
      </span>
      {item.kind === "supabase" && (
        <div className="flex items-center gap-2 text-xs">
          <Switch
            checked={item.allowChanges}
            disabled={busy}
            aria-label={`Allow changes through ${item.name}`}
            onCheckedChange={(allow) =>
              run(
                () => setConnectionChanges(item.id, allow),
                allow
                  ? "Changes are allowed. Its tools are now off: tick them again for each repository."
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
  const [kind, setKind] = useState<Connection["kind"]>("supabase");
  const [name, setName] = useState("supabase");
  const [projectRef, setProjectRef] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const loading = busy || connections === null;
  const supabase = kind === "supabase";

  const failed = useCallback((reason: unknown) => {
    setMessage({ text: reason instanceof Error ? reason.message : "Could not save.", error: true });
  }, []);

  useEffect(() => {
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
          : { text: done, error: false },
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
      const warning = await addConnection(
        supabase
          ? { kind, name: name.trim(), projectRef: projectRef.trim(), token: secret }
          : { kind, name: name.trim(), url: url.trim(), ...(secret ? { token: secret } : {}) },
      );
      setProjectRef("");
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
          Nothing can be used until you tick tools for a repository.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {connections?.map((item) => (
          <ConnectionRow key={item.id} item={item} busy={busy} run={run} />
        ))}
        <form className="flex flex-col gap-3" onSubmit={add}>
          <Field label="Kind">
            <Select
              value={kind}
              disabled={busy}
              onChange={(event) => setKind(event.target.value === "custom" ? "custom" : "supabase")}
            >
              <option value="supabase">Supabase project</option>
              <option value="custom">Other MCP server</option>
            </Select>
          </Field>
          <p className="m-0 text-xs text-muted-foreground">
            {supabase
              ? "Read-only until you allow changes. Use a development project, not production: a job can read any row in it."
              : "A ticked tool may change things, and one that runs any command cannot be limited further. Give the token only the access jobs need."}
          </p>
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
          {supabase ? (
            <Field label="Project reference" hint="In Supabase: Project Settings, General.">
              <Input
                required
                value={projectRef}
                disabled={loading}
                pattern="[a-z0-9]{16,40}"
                autoComplete="off"
                autoCapitalize="none"
                className="font-mono text-xs"
                onChange={(event) => setProjectRef(event.target.value)}
              />
            </Field>
          ) : (
            <Field label="Address" hint="The server's https address. Do not put a key in it: use the token box.">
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
          )}
          <Field
            label={supabase ? "Access token" : "Access token (if it needs one)"}
            hint={supabase ? "Made in your Supabase account under Access Tokens." : "Sent as a Bearer token."}
          >
            <Input
              required={supabase}
              type="password"
              value={token}
              disabled={loading}
              autoComplete="off"
              onChange={(event) => setToken(event.target.value)}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={loading || !name || (supabase ? !projectRef || !token : !url)}>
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
