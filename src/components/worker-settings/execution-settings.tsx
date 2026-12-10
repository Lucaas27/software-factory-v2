import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { getSettings, saveSettings, SettingsApiError, type Provider, type Settings } from "./api";
import { ProviderFields } from "./provider-fields";

export function ExecutionSettings() {
  const headingId = useId();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [maxConcurrent, setMaxConcurrent] = useState("2");
  const [selected, setSelected] = useState<Provider[]>([]);
  const [maxAttempts, setMaxAttempts] = useState("3");
  const [delivery, setDelivery] = useState<"manual" | "open_pr" | "auto_merge">("manual");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const busy = useRef(false);

  async function reload() {
    if (busy.current) {
      return;
    }

    busy.current = true;
    setLoading(true);
    setMessage(null);

    try {
      const current = await getSettings();

      setSettings(current);
      setMaxConcurrent(String(current.maxConcurrent));
      setMaxAttempts(String(current.maxAttempts));
      setSelected(current.enabledProviders);
      setDelivery(current.deliveryMode === "open_pr" || current.deliveryMode === "auto_merge" ? current.deliveryMode : "manual");
      setConflict(false);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not load settings.");
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  useEffect(() => {
    void reload();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const count = Number(maxConcurrent);

    if (!settings || busy.current || conflict) {
      return;
    }

    if (!Number.isInteger(count) || count < 1 || count > 32) {
      setMessage("Maximum concurrent attempts must be a whole number from 1 to 32.");
      return;
    }

    const attempts = Number(maxAttempts);

    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 20) {
      setMessage("Attempts per job must be a whole number from 1 to 20.");
      return;
    }

    busy.current = true;
    setSaving(true);
    setMessage(null);

    try {
      const current = await saveSettings({
        version: settings.version,
        maxConcurrent: count,
        enabledProviders: selected,
        deliveryMode: delivery,
        maxAttempts: attempts,
      });

      setSettings(current);
      setMaxConcurrent(String(current.maxConcurrent));
      setMaxAttempts(String(current.maxAttempts));
      setSelected(current.enabledProviders);
      setDelivery(current.deliveryMode === "open_pr" || current.deliveryMode === "auto_merge" ? current.deliveryMode : "manual");
      setMessage("Execution settings saved.");
    } catch (error) {
      if (error instanceof SettingsApiError && error.status === 409) {
        setConflict(true);
        setMessage(
          "Settings changed elsewhere. Reload settings before saving again; reloading discards your edits.",
        );
      } else {
        setMessage(
          `${error instanceof Error ? error.message : "Could not save settings."} `
          + "The outcome may be unknown. Reload settings to check before trying again.",
        );
        setConflict(true);
      }
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  return (
    <section id="execution-settings" aria-labelledby={headingId}>
      <h2 id={headingId}>Execution settings</h2>
      <p>Changes do not stop active attempts. They apply to attempts claimed from now on.</p>
      <p>Choose no providers to pause new claims.</p>
      {loading && <p role="status">Loading execution settings…</p>}
      {settings && (
        <form onSubmit={submit}>
          <label>
            Maximum concurrent attempts
            <input
              type="number"
              min="1"
              max="32"
              step="1"
              required
              value={maxConcurrent}
              onChange={(event) => setMaxConcurrent(event.target.value)}
              disabled={loading || saving}
            />
          </label>
          <label>
            Attempts per job before a retry needs "Retry anyway"
            <input
              type="number"
              min="1"
              max="20"
              step="1"
              required
              value={maxAttempts}
              onChange={(event) => setMaxAttempts(event.target.value)}
              disabled={loading || saving}
            />
          </label>
          <label>
            Finished work (default for all repositories)
            <select
              value={delivery}
              onChange={(event) => setDelivery(event.target.value as "manual" | "open_pr" | "auto_merge")}
              disabled={loading || saving}
            >
              <option value="manual">Off: I review and push myself</option>
              <option value="open_pr">Open a pull request only</option>
              <option value="auto_merge">Open a pull request and merge it when checks pass (GitHub only)</option>
            </select>
          </label>
          <ProviderFields
            legend="Enabled providers"
            value={selected}
            onChange={setSelected}
            disabled={loading || saving}
          />
          <button type="submit" disabled={loading || saving || conflict}>
            {saving ? "Saving…" : "Save execution settings"}
          </button>
        </form>
      )}
      {!loading && (!settings || conflict) && (
        <button type="button" onClick={() => void reload()}>Reload execution settings</button>
      )}
      {message && <p role={message === "Execution settings saved." ? "status" : "alert"}>{message}</p>}
    </section>
  );
}
