"use client";

import { useEffect, useId, useState } from "react";
import { type Protection, suggestedProtection } from "../../secrets/protect";
import { Input } from "../ui/field";
import { protectionAllowed } from "./api";

// `undefined` means nobody has chosen: a known name is then suggested, and otherwise nothing is sent.
export type ProtectionChoice = Protection | null | undefined;

/** Whether this factory can keep values: null until it is known. */
export function useProtectionAllowed(): boolean | null {
  const [allowed, setAllowed] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    protectionAllowed().then(
      (value) => cancelled || setAllowed(value),
      () => cancelled || setAllowed(false),
    );

    return () => {
      cancelled = true;
    };
  }, []);

  return allowed;
}

/** What to send with a value: hosts to keep it, null to give it to the agent, undefined to say nothing. */
export function protectionToSend(name: string, choice: ProtectionChoice, allowed: boolean): ProtectionChoice {
  if (!allowed) {
    return undefined;
  }

  const chosen = choice === undefined ? (suggestedProtection(name) ?? undefined) : choice;

  return chosen && { ...chosen, hosts: chosen.hosts.map((host) => host.trim()).filter(Boolean) };
}

type Saved = Record<string, Protection | null>;

/**
 * Who holds a secret on screen: what the person chose for this name, else what is saved, else the suggestion for a new
 * one.
 */
export function holderOf(
  name: string,
  choice: { name: string; value: Protection | null } | undefined,
  saved: Saved,
): Protection | null {
  if (choice?.name === name) {
    return choice.value;
  }

  return Object.hasOwn(saved, name) ? saved[name]! : suggestedProtection(name);
}

/** As `protectionToSend`, for an answer to a question: a saved secret is left as it is unless the person chose. */
export function answerProtection(
  name: string,
  choice: ProtectionChoice,
  saved: Saved,
  allowed: boolean,
): ProtectionChoice {
  return choice === undefined && Object.hasOwn(saved, name) ? undefined : protectionToSend(name, choice, allowed);
}

/** Who holds one secret, and for a kept one where it may be sent. */
export function ProtectionFields({
  name,
  value,
  onChange,
}: {
  name: string;
  value: Protection | null;
  onChange: (value: Protection | null) => void;
}) {
  const id = useId();

  return (
    <div className="flex flex-col gap-1 text-xs">
      <label htmlFor={`${id}-holder`} className="sr-only">
        Who holds {name || "this value"}
      </label>
      <select
        id={`${id}-holder`}
        value={value ? "kept" : "given"}
        onChange={(event) =>
          onChange(event.target.value === "kept" ? (suggestedProtection(name) ?? { hosts: [""], inBody: false }) : null)
        }
      >
        <option value="given">Given to the agent</option>
        <option value="kept">Kept by the factory</option>
      </select>
      <p className="m-0 text-muted-foreground">
        {value
          ? "The job gets a stand-in, never the real value. The factory puts the real one back only on calls to the sites below."
          : "The job gets the real value. The agent and its commands can read it."}
      </p>
      {value && (
        <>
          <label htmlFor={`${id}-hosts`}>Sites it may be sent to</label>
          <Input
            id={`${id}-hosts`}
            required
            value={value.hosts.join(",")}
            placeholder="api.example.com"
            autoComplete="off"
            className="font-mono text-xs"
            onChange={(event) => onChange({ ...value, hosts: event.target.value.split(",") })}
          />
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={value.inBody}
              onChange={(event) => onChange({ ...value, inBody: event.target.checked })}
            />
            Also swap it inside request bodies
          </label>
          <p className="m-0 text-muted-foreground">
            Needed to upload a key to a service. An agent that sets out to can then get the value back.
          </p>
          <p className="m-0 text-muted-foreground">
            Not for database passwords, signing keys or AWS keys, which are not sent as they are.
          </p>
        </>
      )}
    </div>
  );
}
