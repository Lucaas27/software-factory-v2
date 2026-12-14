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

export type ReviewFacts = {
  // The latest attempt's delivery, if the worker reported one.
  delivery: { status: string; detail: string; mergeWhenGreen?: boolean } | null;
  // What the agent wrote about being unsure, for the latest attempt.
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

  if (facts.unsure) {
    reasons.push({ kind: "agent_unsure", tone: "attention", title: "Agent unsure", detail: facts.unsure });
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
