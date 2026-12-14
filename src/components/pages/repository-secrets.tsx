"use client";

import { Trash2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import type { Repository } from "../../repositories/model";
import { environmentName } from "../../secrets/env";
import type { Protection } from "../../secrets/protect";
import {
  listRepositorySecrets,
  type RepositorySecretList,
  removeRepositorySecret,
  setRepositorySecret,
} from "../dashboard/api";
import { holderOf, ProtectionFields, protectionToSend, useProtectionAllowed } from "../dashboard/protection-fields";
import { Button } from "../ui/button";
import { Input } from "../ui/field";

/** Variables every job of this repository gets. Only the names are ever shown. */
export function RepositorySecrets({ repository }: { repository: Repository }) {
  const id = useId();
  const [saved, setSaved] = useState<RepositorySecretList | null>(null);
  const names = saved?.names ?? null;
  // Kept with the name it was made for, so it does not follow the person to another secret.
  const [choice, setChoice] = useState<{ name: string; value: Protection | null }>();
  const allowed = useProtectionAllowed();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  async function run(action: () => Promise<RepositorySecretList>, done: string | null) {
    setBusy(true);
    setMessage(null);

    try {
      setSaved(await action());
      if (done) setMessage({ text: done, error: false });
      return true;
    } catch (reason) {
      setMessage({ text: reason instanceof Error ? reason.message : "Could not save.", error: true });
      return false;
    } finally {
      setBusy(false);
    }
  }

  // A saved secret keeps who holds it until that is changed; only a new one gets a suggestion.
  const holder = holderOf(
    name,
    choice,
    Object.fromEntries((names ?? []).map((item) => [item, saved?.protections[item] ?? null])),
  );

  async function add(event: FormEvent) {
    event.preventDefault();
    const parsed = environmentName.safeParse(name.trim());

    if (!parsed.success) {
      setMessage({ text: parsed.error.issues[0]?.message ?? "Check the name.", error: true });
      return;
    }

    const protection = protectionToSend(parsed.data, holder, allowed === true);

    if (await run(() => setRepositorySecret(repository, parsed.data, value, protection), `Saved ${parsed.data}.`)) {
      setChoice(undefined);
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
          Set for every job of this repository as environment variables. Stored encrypted and masked in the job history.
          The agent can read and use those given to it, so prefer test keys with only the access it needs. Those kept by
          the factory it can use but not read.
        </p>
        {names?.length === 0 && <p className="m-0 text-xs text-muted-foreground">None yet.</p>}
        {names?.map((item) => (
          <div key={item} className="flex items-center gap-2">
            <span className="min-w-0 flex-1 break-all font-mono text-xs">
              {item}
              {saved?.protections[item] && (
                <span className="block font-sans text-muted-foreground">
                  Kept by the factory: {saved.protections[item].hosts.join(", ")}
                </span>
              )}
            </span>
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
          {allowed && <ProtectionFields name={name} value={holder} onChange={(value) => setChoice({ name, value })} />}
          <Button
            type="submit"
            size="sm"
            variant="outline"
            className="self-start"
            disabled={busy || !name || !value || allowed === null}
          >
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
