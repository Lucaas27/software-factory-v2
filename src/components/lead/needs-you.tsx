"use client";

import { Hand } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { type StopName, stopWords } from "../../lead/decision";
import { keepFresh } from "../shell/attention";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/field";
import { Markdown } from "../ui/markdown";
import { JobNumber } from "../work/job-number";
import { allowItem, getLead, handOverGoal, replyToItem, type WaitingItem } from "./api";

const capital = (words: string) => words[0]!.toUpperCase() + words.slice(1);

/** Which items belong on a job's panel. */
export const aboutJob =
  (id: string) =>
  ({ subject }: WaitingItem): boolean =>
    "jobId" in subject && subject.jobId === id;

/** Which items belong on a goal's page: about its plan, from its planner, or about one of its jobs. */
export const aboutGoal =
  (id: string, jobIds: readonly string[]) =>
  ({ subject, plannerOf }: WaitingItem): boolean =>
    "goalId" in subject ? subject.goalId === id : plannerOf === id || jobIds.includes(subject.jobId);

function hrefOf({ subject, plannerOf }: WaitingItem): string {
  const goalId = "goalId" in subject ? subject.goalId : plannerOf;

  return goalId ? `/goals/${encodeURIComponent(goalId)}` : `/work#job-${"jobId" in subject ? subject.jobId : ""}`;
}

type Actions = {
  onAllow: (item: WaitingItem) => Promise<void>;
  onReply: (item: WaitingItem, text: string) => Promise<void>;
  onHandOver: (item: WaitingItem) => Promise<void>;
};

/** What waits for the owner's decision, oldest first. */
export function NeedsYouList({
  items,
  ...rest
}: {
  items: WaitingItem[];
  // On the job's own panel, which has the form that answers its agent.
  onJob?: boolean;
} & Actions) {
  if (items.length === 0) {
    return null;
  }

  return (
    <section aria-labelledby="needs-you" className="mb-6 flex flex-col gap-3">
      <h2 id="needs-you" className="m-0 flex items-center gap-2 font-mono text-base font-semibold">
        <Hand className="size-4 text-warning" aria-hidden />
        Needs you
        <Badge tone="warning">{items.length}</Badge>
      </h2>
      {items.map((item) => (
        <NeedsYouItem key={item.id} item={item} {...rest} />
      ))}
    </section>
  );
}

function NeedsYouItem({
  item,
  onJob = false,
  onAllow,
  onReply,
  onHandOver,
}: { item: WaitingItem; onJob?: boolean } & Actions) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stopped = item.stops.length > 0;

  async function run(action: () => Promise<void>) {
    setPending(true);
    setError(null);

    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "That did not work.");
    } finally {
      setPending(false);
    }
  }

  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-lg border border-warning/40 bg-card p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Link href={hrefOf(item)} className="min-w-0 font-medium text-foreground hover:text-primary">
          {item.jobNumber && <JobNumber number={item.jobNumber} />}
          {item.title}
        </Link>
        {item.stops.map((stop: StopName) => (
          <Badge key={stop} tone="warning">
            {capital(stopWords[stop])}
          </Badge>
        ))}
      </div>
      <Markdown>{item.question}</Markdown>
      {item.matches.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="What it touches">
          {item.matches.map((match, index) => (
            <li key={`${match.path}-${index}`} className="min-w-0 rounded-md bg-muted px-3 py-2 font-mono text-xs">
              <span className="block break-all text-muted-foreground">{match.path}</span>
              <span className="block whitespace-pre-wrap break-words">{match.line}</span>
            </li>
          ))}
        </ul>
      )}
      {item.recommendation && (
        <div>
          <span className="text-xs font-medium text-muted-foreground">The lead agent advises</span>
          <Markdown>{item.recommendation}</Markdown>
        </div>
      )}
      <p className="m-0 text-xs text-muted-foreground">Why you are asked: {item.reason}</p>
      {onJob && item.kind === "question" ? (
        <p className="m-0">Answer the agent below.</p>
      ) : item.secrets ? (
        <p className="m-0">
          The agent asks for environment variables.{" "}
          <Link href={`/work#job-${"jobId" in item.subject ? item.subject.jobId : ""}`} className="text-primary">
            Add them on the job
          </Link>
          , where they are kept sealed.
        </p>
      ) : (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void run(() => onReply(item, text.trim()));
          }}
        >
          <Textarea
            aria-label={`Reply about ${item.title}`}
            className="min-h-16"
            rows={2}
            value={text}
            maxLength={item.kind === "question" ? 3_000 : 4_000}
            disabled={pending}
            placeholder={item.kind === "question" ? "Your answer to the agent" : "Say what should happen"}
            onChange={(event) => setText(event.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            {stopped && (
              <Button size="sm" disabled={pending} onClick={() => void run(() => onAllow(item))}>
                Allow
              </Button>
            )}
            {item.canHandOver && (
              <Button size="sm" disabled={pending} onClick={() => void run(() => onHandOver(item))}>
                Let the lead decide
              </Button>
            )}
            <Button type="submit" size="sm" variant="outline" disabled={pending || !text.trim()}>
              Reply
            </Button>
            {stopped && (
              <span className="text-xs text-muted-foreground">
                A reply guides the lead agent. It does not allow it.
              </span>
            )}
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="m-0 text-danger">
          {error}
        </p>
      )}
    </article>
  );
}

/** The list, kept up to date. `about` narrows it to one job or goal; without it, everything is shown. */
export function NeedsYou({
  about,
  onJob,
  onChanged,
}: {
  about?: (item: WaitingItem) => boolean;
  onJob?: boolean;
  onChanged?: () => void | Promise<void>;
}) {
  const [items, setItems] = useState<WaitingItem[]>([]);
  const load = useCallback(async () => {
    try {
      setItems((await getLead()).items);
    } catch {
      // Only an extra on these pages. The next look tries again.
    }
  }, []);
  const latest = useRef(load);
  latest.current = load;

  useEffect(() => {
    void latest.current();

    return keepFresh(() => void latest.current());
  }, []);

  const then = async (next: { items: WaitingItem[] }) => {
    setItems(next.items);
    await onChanged?.();
  };

  return (
    <NeedsYouList
      items={about ? items.filter(about) : items}
      onJob={onJob}
      onAllow={async (item) => then(await allowItem(item.id))}
      onReply={async (item, text) => then(await replyToItem(item.id, text))}
      onHandOver={async (item) => {
        if ("goalId" in item.subject) {
          await handOverGoal(item.subject.goalId);
          await then(await getLead());
        }
      }}
    />
  );
}
