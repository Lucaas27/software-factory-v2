"use client";

import { Trash2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import type { Repository } from "../../repositories/model";
import { environmentName } from "../../secrets/env";
import { listRepositorySecrets, removeRepositorySecret, setRepositorySecret } from "../dashboard/api";
import { Button } from "../ui/button";
import { Input } from "../ui/field";

/** Variables every job of this repository gets. Only the names are ever shown. */
export function RepositorySecrets({ repository }: { repository: Repository }) {
  const id = useId();
  const [names, setNames] = useState<string[] | null>(null);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  async function run(action: () => Promise<string[]>, done: string | null) {
    setBusy(true);
    setMessage(null);

    try {
      setNames(await action());
      if (done) setMessage({ text: done, error: false });
      return true;
    } catch (reason) {
      setMessage({ text: reason instanceof Error ? reason.message : "Could not save.", error: true });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    const parsed = environmentName.safeParse(name.trim());

    if (!parsed.success) {
      setMessage({ text: parsed.error.issues[0]?.message ?? "Check the name.", error: true });
      return;
    }

    if (await run(() => setRepositorySecret(repository, parsed.data, value), `Saved ${parsed.data}.`)) {
      setName("");
      setValue("");
    }
  }

  return (
    <details
      className="text-sm"
      onToggle={(event) =>
        event.currentTarget.open && names === null && void run(() => listRepositorySecrets(repository), null)
      }
    >
      <summary className="cursor-pointer font-medium">Secrets</summary>
      <div className="mt-2 flex flex-col gap-2">
        <p className="m-0 text-xs text-muted-foreground">
          Given to every job of this repository as environment variables. Stored encrypted and masked in the job
          history. The agent can read them and use them, so prefer test keys with only the access it needs.
        </p>
        {names?.length === 0 && <p className="m-0 text-xs text-muted-foreground">None yet.</p>}
        {names?.map((item) => (
          <div key={item} className="flex items-center gap-2">
            <span className="min-w-0 flex-1 break-all font-mono text-xs">{item}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Remove ${item}`}
              disabled={busy}
              onClick={() => void run(() => removeRepositorySecret(repository, item), `Removed ${item}.`)}
            >
              <Trash2 />
            </Button>
          </div>
        ))}
        <form className="flex flex-col gap-2" onSubmit={(event) => void add(event)}>
          <label htmlFor={`${id}-name`} className="sr-only">
            Name
          </label>
          <Input
            id={`${id}-name`}
            required
            value={name}
            placeholder="SUPABASE_URL"
            autoComplete="off"
            autoCapitalize="characters"
            maxLength={64}
            className="font-mono text-xs"
            onChange={(event) => setName(event.target.value.toUpperCase())}
          />
          <label htmlFor={`${id}-value`} className="sr-only">
            Value
          </label>
          <Input
            id={`${id}-value`}
            required
            type="password"
            value={value}
            placeholder="Value"
            autoComplete="off"
            maxLength={4096}
            onChange={(event) => setValue(event.target.value)}
          />
          <Button type="submit" size="sm" variant="outline" className="self-start" disabled={busy || !name || !value}>
            Save secret
          </Button>
        </form>
        {message && (
          <p
            role={message.error ? "alert" : "status"}
            className={message.error ? "m-0 text-xs text-danger" : "m-0 text-xs text-muted-foreground"}
          >
            {message.text}
          </p>
        )}
      </div>
    </details>
  );
}
