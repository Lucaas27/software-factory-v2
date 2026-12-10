import { useId, useState } from "react";
import type { Repository } from "../../repositories/model";
import { setRepositoryDelivery, setRepositoryEnabled } from "./api";

const labels = {
  inherit: "Use the default from execution settings",
  manual: "Off: I review and push myself",
  open_pr: "Open a pull request only",
  auto_merge: "Open a pull request and merge it when checks pass (GitHub only)",
} as const;

export function RepositoryDelivery({ repository, onChanged }: { repository: Repository; onChanged: () => void }) {
  const id = useId();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const current = repository.deliveryMode === "manual" || repository.deliveryMode === "open_pr"
    || repository.deliveryMode === "auto_merge"
    ? repository.deliveryMode
    : "inherit";

  async function change(mode: keyof typeof labels) {
    setPending(true);
    setMessage(null);

    try {
      await setRepositoryDelivery(repository, mode);
      setMessage("Saved. It applies to attempts claimed from now on.");
      onChanged();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save.");
    } finally {
      setPending(false);
    }
  }

  async function toggleEnabled(enabled: boolean) {
    setPending(true);
    setMessage(null);

    try {
      await setRepositoryEnabled(repository, enabled);
      onChanged();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div>
      <label>
        <input
          type="checkbox"
          checked={repository.enabled}
          disabled={pending}
          onChange={(event) => void toggleEnabled(event.target.checked)}
        />{" "}
        Enabled (shown in the repository picker)
      </label>{" "}
      <label htmlFor={id}>Finished work</label>{" "}
      <select
        id={id}
        value={current}
        disabled={pending}
        onChange={(event) => void change(event.target.value as keyof typeof labels)}
      >
        {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      {message && <span role="status"> {message}</span>}
    </div>
  );
}
