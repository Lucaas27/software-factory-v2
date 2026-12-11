import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Field, Input, Select } from "../ui/field";
import { getSettings, type Provider, providers, type Settings, SettingsApiError, saveSettings } from "./api";
import { providerLabels } from "./provider-fields";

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
      setDelivery(
        current.deliveryMode === "open_pr" || current.deliveryMode === "auto_merge" ? current.deliveryMode : "manual",
      );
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
      setMessage("Jobs at once must be a whole number from 1 to 32.");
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
      setDelivery(
        current.deliveryMode === "open_pr" || current.deliveryMode === "auto_merge" ? current.deliveryMode : "manual",
      );
      setMessage("Execution settings saved.");
    } catch (error) {
      if (error instanceof SettingsApiError && error.status === 409) {
        setConflict(true);
        setMessage("Settings changed elsewhere. Reload settings before saving again; reloading discards your edits.");
      } else {
        setMessage(
          `${error instanceof Error ? error.message : "Could not save settings."} ` +
            "The outcome may be unknown. Reload settings to check before trying again.",
        );
        setConflict(true);
      }
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  const disabled = loading || saving;

  return (
    <section id="execution-settings" aria-labelledby={headingId}>
      <Card>
        <CardHeader>
          <CardTitle id={headingId}>Execution settings</CardTitle>
          <p className="m-0 text-xs text-muted-foreground">
            Changes do not stop active attempts. They apply to attempts claimed from now on.
          </p>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {loading && (
            <p role="status" className="m-0 text-sm text-muted-foreground">
              Loading execution settings…
            </p>
          )}
          {!settings && <p className="m-0 text-xs text-muted-foreground">Choose no providers to pause new claims.</p>}
          {settings && (
            <form onSubmit={submit} className="flex flex-col gap-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Jobs at once" hint="How many jobs may run at the same time.">
                  <Input
                    type="number"
                    min="1"
                    max="32"
                    step="1"
                    required
                    value={maxConcurrent}
                    onChange={(event) => setMaxConcurrent(event.target.value)}
                    disabled={disabled}
                  />
                </Field>
                <Field label="Attempts per job" hint={'After this many, a retry needs "Retry anyway".'}>
                  <Input
                    type="number"
                    min="1"
                    max="20"
                    step="1"
                    required
                    value={maxAttempts}
                    onChange={(event) => setMaxAttempts(event.target.value)}
                    disabled={disabled}
                  />
                </Field>
              </div>
              <Field label="Finished work (default for all repositories)">
                <Select
                  value={delivery}
                  onChange={(event) => setDelivery(event.target.value as "manual" | "open_pr" | "auto_merge")}
                  disabled={disabled}
                >
                  <option value="manual">Off: I review and push myself</option>
                  <option value="open_pr">Open a pull request only</option>
                  <option value="auto_merge">Open a pull request and merge it when checks pass (GitHub only)</option>
                </Select>
              </Field>
              <fieldset className="m-0 min-w-0 border-0 p-0" disabled={disabled}>
                <legend className="mb-1 p-0 text-sm font-medium">Enabled providers</legend>
                <div className="flex flex-wrap gap-x-5">
                  {providers.map((provider) => (
                    <label key={provider} className="flex min-h-11 items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="size-4"
                        checked={selected.includes(provider)}
                        onChange={(event) =>
                          setSelected(
                            event.target.checked
                              ? [...selected, provider]
                              : selected.filter((item) => item !== provider),
                          )
                        }
                      />
                      {providerLabels[provider]}
                    </label>
                  ))}
                </div>
                <p className="m-0 text-xs text-muted-foreground">Choose no providers to pause new claims.</p>
              </fieldset>
              <div>
                <Button type="submit" size="sm" disabled={disabled || conflict}>
                  {saving ? "Saving…" : "Save execution settings"}
                </Button>
              </div>
            </form>
          )}
          {!loading && (!settings || conflict) && (
            <div>
              <Button variant="outline" size="sm" onClick={() => void reload()}>
                Reload execution settings
              </Button>
            </div>
          )}
          {message && (
            <p
              role={message === "Execution settings saved." ? "status" : "alert"}
              className="m-0 text-sm text-muted-foreground"
            >
              {message}
            </p>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
