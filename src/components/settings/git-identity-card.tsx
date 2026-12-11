"use client";

import { GitCommitHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import { clearGitIdentity, getGitIdentity, saveGitIdentity } from "../dashboard/api";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Field, Input } from "../ui/field";

export function GitIdentityCard() {
  const [saved, setSaved] = useState<{ name: string; email: string } | null | undefined>(undefined);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const changed = name.trim() !== (saved?.name ?? "") || email.trim() !== (saved?.email ?? "");

  useEffect(() => {
    getGitIdentity().then(
      (identity) => {
        setSaved(identity);
        setName(identity?.name ?? "");
        setEmail(identity?.email ?? "");
      },
      (reason) => setMessage({ text: reason instanceof Error ? reason.message : "Could not load.", error: true }),
    );
  }, []);

  async function run(action: () => Promise<void>, done: string) {
    setPending(true);
    setMessage(null);

    try {
      await action();
      setMessage({ text: done, error: false });
    } catch (reason) {
      setMessage({ text: reason instanceof Error ? reason.message : "Could not save.", error: true });
    } finally {
      setPending(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <GitCommitHorizontal className="size-4" aria-hidden />
          Commit author
        </CardTitle>
        <p className="m-0 text-xs text-muted-foreground">
          The name and email agents commit as, for both author and committer. Applies to the next job. Empty uses the
          server default.
        </p>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const identity = { name: name.trim(), email: email.trim() };
            void run(async () => {
              await saveGitIdentity(identity);
              setSaved(identity);
            }, "Saved.");
          }}
        >
          <Field label="Name">
            <Input value={name} disabled={pending || saved === undefined} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Email" hint="A GitHub noreply address keeps your real one private.">
            <Input
              type="email"
              value={email}
              disabled={pending || saved === undefined}
              onChange={(e) => setEmail(e.target.value)}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={pending || !changed || !name.trim() || !email.trim()}>
              Save
            </Button>
            {saved && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() =>
                  void run(async () => {
                    await clearGitIdentity();
                    setSaved(null);
                    setName("");
                    setEmail("");
                  }, "Cleared.")
                }
              >
                Use the default
              </Button>
            )}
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
