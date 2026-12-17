"use client";

import { MessageSquare } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { listTokens, removeToken, request, saveToken, type TokenStatus } from "../dashboard/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Field, Input } from "../ui/field";

// What the Slack app is allowed to do: write to you, read what you write back, and nothing else.
const manifest = {
  display_information: { name: "Factory", description: "Your software factory: what needs you, and your replies." },
  features: {
    bot_user: { display_name: "Factory", always_online: true },
    app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
  },
  oauth_config: { scopes: { bot: ["chat:write", "im:history", "im:write"] } },
  settings: {
    event_subscriptions: { bot_events: ["message.im"] },
    interactivity: { is_enabled: true },
    org_deploy_enabled: false,
    socket_mode_enabled: true,
    token_rotation_enabled: false,
  },
};

export const createAppUrl = `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;

const problems: Record<string, string> = {
  not_set_up: "Save both tokens and your member ID first.",
  invalid_auth: "Slack did not accept a token. Check that both are pasted whole.",
  not_allowed_token_type: "The two tokens look swapped. The bot token starts with xoxb-, the app token with xapp-.",
  missing_scope: "A token is missing a permission. The app token needs connections:write.",
  channel_not_found: "Slack did not find you. Check your member ID.",
  unreachable: "Slack did not answer.",
};

export function problemWords(problem: string): string {
  return problems[problem] ?? `Slack answered: ${problem}`;
}

type Status = { owner: string | null; problem: string | null };

async function status(init?: RequestInit): Promise<Status> {
  return (await (await request("/api/v1/settings/slack", init)).json()) as Status;
}

const tokenFields = [
  { name: "slack_bot", label: "Bot token", placeholder: "xoxb-…" },
  { name: "slack_app", label: "App token", placeholder: "xapp-…" },
] as const;

/** Setting up the chat with the factory in Slack: three steps, then a test message. */
export function SlackCard() {
  const [tokens, setTokens] = useState<TokenStatus[] | null>(null);
  const [saved, setSaved] = useState<Status | null>(null);
  const [owner, setOwner] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const load = useCallback(async () => {
    const [nextTokens, next] = await Promise.all([listTokens(), status()]);
    setTokens(nextTokens);
    setSaved(next);
    setOwner(next.owner ?? "");
  }, []);

  useEffect(() => {
    load().catch((reason: unknown) =>
      setMessage({ text: reason instanceof Error ? reason.message : "Could not load.", error: true }),
    );
  }, [load]);

  async function run(action: () => Promise<string>) {
    setPending(true);
    setMessage(null);

    try {
      const text = await action();
      await load();
      setMessage({ text, error: false });
    } catch (reason) {
      setMessage({ text: reason instanceof Error ? reason.message : "Could not save.", error: true });
    } finally {
      setPending(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      for (const field of tokenFields) {
        const value = values[field.name]?.trim();

        if (value) {
          await saveToken(field.name, value);
        }
      }

      await status({
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner: owner.trim() || null }),
      });
      setValues({});

      return "Saved.";
    });
  }

  function test() {
    void run(async () => {
      const response = await request("/api/v1/settings/slack/test", { method: "POST" });
      const { problem } = (await response.json()) as { problem: string | null };

      if (problem) {
        throw new Error(problemWords(problem));
      }

      return "Sent. Look for a message from Factory in Slack.";
    });
  }

  const hint = (name: string) => tokens?.find((token) => token.name === name && token.source === "settings")?.hint;
  const set = tokenFields.every((field) => hint(field.name)) && Boolean(saved?.owner);

  return (
    <Card id="slack">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <MessageSquare className="size-4" aria-hidden />
          Slack
          {saved && set && !saved.problem && <Badge tone="success">On</Badge>}
          {saved && set && saved.problem && <Badge tone="warning">Not working</Badge>}
        </CardTitle>
        <p className="m-0 text-xs text-muted-foreground">
          The factory messages you when something needs you. Reply in the message's thread to answer it, or press Allow.
          Only the member below is obeyed.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ol className="m-0 flex list-decimal flex-col gap-1 pl-5 text-xs text-muted-foreground">
          <li>
            <a href={createAppUrl} target="_blank" rel="noreferrer" className="text-primary">
              Create the Slack app
            </a>
            . It opens with everything filled in: press Create.
          </li>
          <li>Press Install, then copy the Bot User OAuth Token from OAuth &amp; Permissions.</li>
          <li>
            On Basic Information, under App-Level Tokens, generate a token with the connections:write scope and copy it.
          </li>
          <li>Paste both below, check your member ID (your Slack profile, ⋮, Copy member ID) and save.</li>
        </ol>
        {saved?.problem && set && (
          <p role="status" className="m-0 text-xs text-warning">
            {problemWords(saved.problem)}
          </p>
        )}
        <form className="flex flex-col gap-3" onSubmit={save}>
          {tokenFields.map((field) => (
            <Field
              key={field.name}
              label={field.label}
              hint={hint(field.name) ? `Saved, ends in ${hint(field.name)}. Leave empty to keep it.` : "Not set."}
            >
              <Input
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={field.placeholder}
                value={values[field.name] ?? ""}
                disabled={pending || !tokens}
                onChange={(event) => setValues({ ...values, [field.name]: event.target.value })}
              />
            </Field>
          ))}
          <Field label="Your Slack member ID">
            <Input
              placeholder="U…"
              value={owner}
              disabled={pending || !saved}
              onChange={(event) => setOwner(event.target.value)}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={pending || !saved}>
              Save
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={pending || !set} onClick={test}>
              Send a test message
            </Button>
            {set && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={pending}
                onClick={() =>
                  void run(async () => {
                    for (const field of tokenFields) {
                      await removeToken(field.name);
                    }

                    return "Slack is off.";
                  })
                }
              >
                Turn off
              </Button>
            )}
          </div>
          {message && (
            <p
              role={message.error ? "alert" : "status"}
              className={message.error ? "m-0 text-xs text-danger" : "m-0 text-xs text-muted-foreground"}
            >
              {message.text}
            </p>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
