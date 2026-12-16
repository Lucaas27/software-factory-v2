import { secretRefusal } from "../storage/undelivered.ts";

// Why a job sits in Review, in plain words. Built from what the factory already records about the latest attempt.

type ReviewReasonKind =
  | "merged"
  | "pull_request_open"
  | "merge_pending"
  | "not_merged"
  | "delivery_failed"
  | "no_changes"
  | "manual_delivery"
  | "agent_unsure"
  | "not_checked"
  | "asked_questions"
  | "no_proof"
  | "sent_back_before";

export type ReviewReason = {
  kind: ReviewReasonKind;
  // "attention" needs a look before approving; "info" is context.
  tone: "attention" | "info";
  title: string;
  detail: string | null;
  // Delivery can be tried again with the saved commits.
  redeliver?: boolean;
};

// Both parts of the agent's note are kept as one text; this line starts the second.
const uncheckedHeading = "Could not be checked here:";

/** One note from what the agent doubts and what nobody could check where it ran. The doubt is cut last. */
export function joinReview(
  doubt: string | undefined,
  unchecked: string | undefined,
  maxLength: number,
): string | undefined {
  if (!unchecked) {
    return doubt?.slice(0, maxLength);
  }

  const second = `${uncheckedHeading}\n${unchecked}`.slice(0, doubt ? Math.floor(maxLength / 2) : maxLength);

  return doubt ? `${doubt.slice(0, maxLength - second.length - 2)}\n\n${second}` : second;
}

/** Takes such a note apart. Only a doubt keeps work from merging by itself. */
export function splitReview(note: string): { doubt: string | null; unchecked: string | null } {
  const at = note.startsWith(uncheckedHeading) ? 0 : note.indexOf(`\n\n${uncheckedHeading}\n`);

  if (at < 0) {
    return { doubt: note, unchecked: null };
  }

  return {
    doubt: note.slice(0, at).trim() || null,
    unchecked: note.slice(note.indexOf(uncheckedHeading, at) + uncheckedHeading.length).trim() || null,
  };
}

export type ReviewFacts = {
  // The latest attempt's delivery, if the worker reported one.
  delivery: { status: string; detail: string; mergeWhenGreen?: boolean } | null;
  // The agent's note for the latest attempt, as `joinReview` wrote it.
  unsure: string | null;
  questionsAsked: number;
  proofs: number;
  // How many times a person sent this job back before.
  sentBack: number;
};

export function reviewReasons(facts: ReviewFacts): ReviewReason[] {
  const reasons: ReviewReason[] = [];
  const delivery = facts.delivery;

  if (!delivery) {
    reasons.push({
      kind: "manual_delivery",
      tone: "info",
      title: "Branch kept on the worker",
      detail: "Delivery is manual for this repository, so nothing was pushed. Check the branch, then approve.",
    });
  } else if (delivery.status === "merged") {
    reasons.push({ kind: "merged", tone: "info", title: "Merged", detail: delivery.detail });
  } else if (delivery.status === "pull_request_open" && delivery.mergeWhenGreen) {
    reasons.push({
      kind: "merge_pending",
      tone: "info",
      title: "Waiting for checks",
      detail: "It merges by itself once they pass. Send it back to stop that.",
    });
  } else if (delivery.status === "pull_request_open") {
    reasons.push({
      kind: "pull_request_open",
      tone: "info",
      title: "Pull request waiting for you",
      detail: delivery.detail,
    });
  } else if (delivery.status === "not_merged") {
    const detail = delivery.detail;
    const title = /conflict/i.test(detail)
      ? "Merge conflict"
      : /check/i.test(detail)
        ? "Checks did not pass"
        : "Not merged automatically";
    reasons.push({ kind: "not_merged", tone: "attention", title, detail });
  } else if (delivery.status === "no_changes") {
    reasons.push({ kind: "no_changes", tone: "attention", title: "No changes made", detail: delivery.detail });
  } else {
    reasons.push({
      kind: "delivery_failed",
      tone: "attention",
      title: "Delivery failed",
      detail: delivery.detail,
      redeliver: !delivery.detail.startsWith(secretRefusal),
    });
  }

  const { doubt, unchecked } = facts.unsure ? splitReview(facts.unsure) : { doubt: null, unchecked: null };

  if (doubt) {
    reasons.push({ kind: "agent_unsure", tone: "attention", title: "Agent unsure", detail: doubt });
  }

  if (unchecked) {
    reasons.push({ kind: "not_checked", tone: "info", title: "Could not be checked here", detail: unchecked });
  }

  if (facts.questionsAsked > 0) {
    reasons.push({
      kind: "asked_questions",
      tone: "info",
      title: facts.questionsAsked === 1 ? "Asked a question" : `Asked ${facts.questionsAsked} questions`,
      detail: "The agent needed a decision during this attempt. Check the answer was followed.",
    });
  }

  if (facts.proofs === 0) {
    reasons.push({
      kind: "no_proof",
      tone: "attention",
      title: "No proof attached",
      detail: "The agent saved no screenshots or output showing the change works.",
    });
  }

  if (facts.sentBack > 0) {
    reasons.push({
      kind: "sent_back_before",
      tone: "info",
      title: facts.sentBack === 1 ? "Sent back once before" : `Sent back ${facts.sentBack} times before`,
      detail: null,
    });
  }

  return reasons;
}
