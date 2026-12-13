"use client";

import { Plug } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { Connection } from "../../storage/connections";
import { addConnection, listConnections, removeConnection } from "../dashboard/api";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Field, Input } from "../ui/field";

/** Outside services jobs may read through the factory. A token is stored encrypted and never shown again. */
export function ConnectionsCard() {
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [name, setName] = useState("supabase");
  const [projectRef, setProjectRef] = useState("");
  const [token, setToken] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const loading = busy || connections === null;

  const failed = useCallback((reason: unknown) => {
    setMessage({ text: reason instanceof Error ? reason.message : "Could not save.", error: true });
  }, []);

  useEffect(() => {
    listConnections().then(setConnections, failed);
  }, [failed]);

  async function run(action: () => Promise<void>, done: string) {
    setBusy(true);
    setMessage(null);

    try {
      await action();
      setConnections(await listConnections());
      setMessage({ text: done, error: false });
    } catch (reason) {
      failed(reason);
    } finally {
      setBusy(false);
    }
  }

  function add(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      await addConnection({ name: name.trim(), projectRef: projectRef.trim(), token: token.trim() });
      setProjectRef("");
      setToken("");
    }, "Saved. Switch it on for a repository on the Repositories page.");
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Plug className="size-4" aria-hidden />
          Connections
        </CardTitle>
        <p className="m-0 text-xs text-muted-foreground">
          Lets Claude jobs read a Supabase project. The factory keeps the token and makes the calls, read-only; the job
          never sees it. Use a development project, not production: a job can read any row in it.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {connections?.map((item) => (
          <div key={item.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="min-w-0 flex-1 break-all">
              <span className="font-medium">{item.name}</span>{" "}
              <span className="text-xs text-muted-foreground">
                project {item.projectRef}, token ends in {item.hint}
              </span>
            </span>
            {removing === item.id ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setRemoving(null);
                    void run(() => removeConnection(item.id), `Removed ${item.name}.`);
                  }}
                >
                  Remove {item.name}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setRemoving(null)}>
                  Keep
                </Button>
              </>
            ) : (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setRemoving(item.id)}>
                Remove
              </Button>
            )}
          </div>
        ))}
        <form className="flex flex-col gap-3" onSubmit={add}>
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
          <Field label="Access token" hint="Made in your Supabase account under Access Tokens.">
            <Input
              required
              type="password"
              value={token}
              disabled={loading}
              autoComplete="off"
              onChange={(event) => setToken(event.target.value)}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={loading || !name || !projectRef || !token}>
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
