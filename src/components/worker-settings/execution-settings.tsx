import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { getSettings, saveSettings, SettingsApiError, type Provider, type Settings } from "./api";
import { ProviderFields } from "./provider-fields";

export function ExecutionSettings() {
  const headingId = useId();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [maxConcurrent, setMaxConcurrent] = useState("2");
  const [selected, setSelected] = useState<Provider[]>([]);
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
      setSelected(current.enabledProviders);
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

    busy.current = true;
    setSaving(true);
    setMessage(null);

    try {
      const current = await saveSettings({
        version: settings.version,
        maxConcurrent: count,
        enabledProviders: selected,
      });

      setSettings(current);
      setMaxConcurrent(String(current.maxConcurrent));
      setSelected(current.enabledProviders);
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
      <p>Changes do not stop active attempts. Delivery is manual only.</p>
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
