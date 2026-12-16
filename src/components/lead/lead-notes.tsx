"use client";

import { useEffect, useState } from "react";
import { messageTime } from "../goals/goal-chat";
import { Markdown } from "../ui/markdown";
import { getDecisions, type LeadNote } from "./api";

const decided: Record<LeadNote["action"], string> = {
  merge: "Approved it to be merged",
  accept: "Accepted it as done",
  send_back: "Sent it back",
  approve: "Approved the plan",
  change: "Asked for changes to the plan",
  answer: "Answered the agent",
  retry: "Had it tried again",
  split: "Split it into smaller jobs",
  ask_owner: "Asked you",
  merge_gave_up: "Approved it, but the merge did not go through",
};

/** What the lead agent decided, newest first, and why. */
export function DecisionList({ decisions }: { decisions: LeadNote[] }) {
  if (decisions.length === 0) {
    return null;
  }

  return (
    <section aria-label="What the lead agent decided" className="flex flex-col gap-2 text-sm">
      <h3 className="m-0 font-mono text-sm font-semibold">What the lead agent decided</h3>
      <ol className="m-0 flex list-none flex-col gap-2 p-0">
        {decisions.map((decision) => (
          <li key={decision.id} className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-card p-3">
            <span className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{decided[decision.action] ?? decision.action}</span>
              <time
                dateTime={new Date(decision.decidedAt).toISOString()}
                className="ml-auto text-xs text-muted-foreground"
              >
                {messageTime(decision.decidedAt)}
              </time>
            </span>
            <Markdown>{decision.reason}</Markdown>
            {decision.text && (
              <Markdown className="border-l-2 border-border pl-3 text-muted-foreground">{decision.text}</Markdown>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** `version` changes when the job or goal does, which is when there may be a new decision to read. */
export function LeadNotes({
  subject,
  version,
}: {
  subject: { jobId: string } | { goalId: string };
  version: number | string;
}) {
  const [decisions, setDecisions] = useState<LeadNote[]>([]);
  const key = new URLSearchParams(subject).toString();

  useEffect(() => {
    let current = true;
    getDecisions(Object.fromEntries(new URLSearchParams(key)) as typeof subject).then(
      (next) => current && setDecisions(next),
      // Only an extra: the job or goal itself is still shown.
      () => {},
    );

    return () => {
      current = false;
    };
  }, [key, version]);

  return <DecisionList decisions={decisions} />;
}
