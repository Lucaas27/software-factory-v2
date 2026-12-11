import { useRef, useState, type FormEvent } from "react";
import { registerRepository } from "./api";

export function CreateRepositoryForm({ onCreated }: { onCreated: () => void }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const busy = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current) {
      return;
    }
    const form = event.currentTarget;
    const data = new FormData(form);
    busy.current = true;
    setPending(true);
    setMessage(null);
    try {
      await registerRepository({
        provider: String(data.get("provider")) as "github" | "bitbucket",
        owner: String(data.get("owner")),
        name: String(data.get("name")),
        defaultBranch: String(data.get("defaultBranch")),
      });
      form.reset();
      setMessage("Repository registered. Refreshing the repository list.");
      onCreated();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The request failed.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <details className="creation-panel" id="register-repository">
      <summary>Register repository</summary>
      <form className="creation-form" onSubmit={submit}>
        <p>Registers local metadata only; the branch is not verified remotely.</p>
        <fieldset disabled={pending}>
          <label>
            Provider
            <select name="provider" defaultValue="github">
              <option value="github">GitHub</option>
              <option value="bitbucket">Bitbucket Cloud</option>
            </select>
          </label>
          <label>Owner or workspace <input name="owner" required maxLength={100} /></label>
          <label>Repository name <input name="name" required maxLength={100} /></label>
          <label>Default branch <input name="defaultBranch" required maxLength={255} defaultValue="main" /></label>
        </fieldset>
        <button type="submit" className="form-button" disabled={pending}>
          {pending ? "Registering…" : "Register repository"}
        </button>
        {message && <p className="form-message" role="status">{message}</p>}
      </form>
    </details>
  );
}
