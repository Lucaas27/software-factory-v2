"use client";

import { useState } from "react";
import { jobEnvironmentInput } from "../../secrets/env";
import { EnvironmentFields, type EnvironmentRow, environmentEntries } from "../dashboard/environment-fields";
import { useProtectionAllowed } from "../dashboard/protection-fields";
import { getJobEnvironment, setJobEnvironment } from "./api";

/** Names of a job's environment variables, and a way to replace them. Values are never shown. */
export function JobEnvironment({ jobId, locked }: { jobId: string; locked: boolean }) {
  const [names, setNames] = useState<string[] | null>(null);
  const [rows, setRows] = useState<EnvironmentRow[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const allowed = useProtectionAllowed();

  async function load() {
    try {
      setNames(await getJobEnvironment(jobId));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not load the variables.");
    }
  }

  async function save() {
    const parsed = jobEnvironmentInput.safeParse(environmentEntries(rows, allowed === true));

    if (!parsed.success) {
      setMessage(parsed.error.issues[0]?.message ?? "Check the environment variables.");
      return;
    }

    setBusy(true);
    setMessage(null);

    try {
      setNames(await setJobEnvironment(jobId, parsed.data));
      setRows([]);
      setMessage(parsed.data.length ? "Saved. The next attempt gets these variables." : "All variables removed.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save the variables.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details onToggle={(event) => event.currentTarget.open && names === null && void load()}>
      <summary>Environment variables</summary>
      {names === null ? (
        <p role="status">Loading…</p>
      ) : (
        <p>{names.length ? `Set: ${names.join(", ")}. Values are hidden.` : "None set."}</p>
      )}
      {locked ? (
        <p>They can be changed once the worker has finished this attempt.</p>
      ) : (
        <>
          <p>Saving replaces everything above. Leave empty and save to remove all.</p>
          <EnvironmentFields rows={rows} onChange={setRows} disabled={busy} protectable={allowed === true} />
          <button type="button" disabled={busy} onClick={() => void save()}>
            Save variables
          </button>
        </>
      )}
      {message && <p role="status">{message}</p>}
    </details>
  );
}
