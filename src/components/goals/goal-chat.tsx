"use client";

import { Send } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { type GoalDetail, sendGoalMessage } from "../dashboard/api";
import { Button } from "../ui/button";
import { Textarea } from "../ui/field";
import { Markdown } from "../ui/markdown";

const agentNames: Record<string, string> = { claude: "Claude", codex: "Codex", copilot: "Copilot" };

/** Who does the writing: "Claude · Opus · medium effort". */
export function agentLabel({ provider, model, effort }: { provider: string; model?: string; effort?: string }): string {
  // Claude's short names read as names; a full model name is left as it is.
  const named = model && /^[a-z]+$/.test(model) ? model[0]!.toUpperCase() + model.slice(1) : model;

  return [agentNames[provider] ?? provider, named ?? "default model", effort && `${effort} effort`]
    .filter(Boolean)
    .join(" · ");
}

/** The time of day, with the date for a message from another day. */
export function messageTime(at: number, now = Date.now()): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  return date.toDateString() === new Date(now).toDateString()
    ? time
    : `${date.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`;
}

export function GoalChat({ detail }: { detail: GoalDetail }) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const open = detail.goal.state === "draft";
  const planner = detail.goal.planner ?? detail.goal;
  const count = detail.messages.length;

  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [count]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = text.trim();

    if (!value) {
      return;
    }

    setPending(true);
    setError(null);

    try {
      await sendGoalMessage(detail.goal.id, value);
      setText("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The message could not be sent.");
    } finally {
      setPending(false);
    }
  }

  return (
    <aside aria-labelledby="chat-heading" className="flex min-h-80 flex-col rounded-lg border border-border bg-card">
      <div className="border-b border-border px-4 py-3">
        <h2 id="chat-heading" className="m-0 font-mono text-sm font-semibold">
          Talk to the planner
        </h2>
        <p className="m-0 text-xs text-muted-foreground">{agentLabel(planner)}</p>
      </div>
      <div className="flex max-h-[28rem] flex-1 flex-col gap-3 overflow-y-auto p-4" aria-live="polite">
        {detail.messages.length === 0 && (
          <p className="m-0 text-sm text-muted-foreground">
            {detail.goal.discussing
              ? "The planner replies here with a few questions about your idea."
              : "Ask a question or ask for changes. The plan is rewritten only when something in it should change."}
          </p>
        )}
        {detail.messages.map((message) => (
          <div
            key={message.id}
            className={
              message.author === "you"
                ? "ml-6 rounded-lg bg-primary/15 p-3 text-sm"
                : "mr-6 rounded-lg bg-muted p-3 text-sm"
            }
          >
            <span className="mb-1 block text-xs font-medium text-muted-foreground">
              {message.author !== "you" ? "Planner" : message.byLead ? "Lead agent" : "You"}
              {message.agent && ` · ${agentLabel(message.agent)}`}
              {" · "}
              <time dateTime={new Date(message.createdAt).toISOString()}>{messageTime(message.createdAt)}</time>
            </span>
            <Markdown>{message.text}</Markdown>
          </div>
        ))}
        <div ref={end} />
      </div>
      {open ? (
        <form className="flex flex-col gap-2 border-t border-border p-3" onSubmit={(event) => void send(event)}>
          <Textarea
            aria-label="Message to the planner"
            value={text}
            rows={3}
            maxLength={4_000}
            disabled={pending}
            placeholder={
              detail.goal.discussing ? "Just me for now, as a web app" : "Split the export into CSV first, JSON later"
            }
            onChange={(event) => setText(event.target.value)}
          />
          {error && (
            <p role="alert" className="m-0 text-sm text-danger">
              {error}
            </p>
          )}
          <Button type="submit" size="sm" className="self-end" disabled={pending || !text.trim()}>
            <Send />
            {pending ? "Sending…" : "Send"}
          </Button>
        </form>
      ) : (
        <p className="m-0 border-t border-border p-3 text-xs text-muted-foreground">
          The chat closes once the plan is approved or the goal is cancelled.
        </p>
      )}
    </aside>
  );
}
