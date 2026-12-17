import { z } from "zod";
import { hasCycle, plannedJob } from "../goals/plan.ts";
import { proofName } from "../proofs/model.ts";

// What the lead agent may decide. Its answer is a file in this shape and nothing else, so what is not listed here it
// cannot do. Loaded by the worker, so keep it type-strip safe.

/** What always waits for the owner. The lead answers yes or no to each of these in every decision. */
export const stopNames = ["release", "spending", "access", "data_deletion", "product_change"] as const;
export type StopName = (typeof stopNames)[number];

/** The stops in plain words, as they are shown to the owner. */
export const stopWords: Record<StopName, string> = {
  release: "a production release",
  spending: "spending money",
  access: "new accounts, secrets or wider access",
  data_deletion: "deleting data",
  product_change: "changing what the product is",
};

export const leadLimits = {
  sendBacks: 3,
  planChanges: 2,
  retries: 2,
  mergeGiveUps: 2,
  runsPerDay: 120,
  runMs: 20 * 60_000,
  // Tries of one run before the owner is asked.
  tries: 2,
  questionWaitMs: 30 * 60_000,
  checksWaitMs: 60 * 60_000,
  // A documentation, test, CI or chore change below this many changed lines gets the short review.
  smallChangeLines: 100,
} as const;

export const leadKinds = ["review", "plan", "question", "failure"] as const;
export type LeadKind = (typeof leadKinds)[number];

export const leadActions = {
  review: ["merge", "accept", "send_back", "ask_owner"],
  plan: ["approve", "change", "ask_owner"],
  question: ["answer", "ask_owner"],
  failure: ["retry", "split", "ask_owner"],
} as const satisfies Record<LeadKind, readonly string[]>;

export type LeadAction = (typeof leadActions)[LeadKind][number];

const needsText: readonly string[] = ["send_back", "change", "answer", "retry", "ask_owner"];

const answers = z
  .object({
    release: z.boolean(),
    spending: z.boolean(),
    access: z.boolean(),
    data_deletion: z.boolean(),
    product_change: z.boolean(),
  })
  .strict();

export type LeadDecision = {
  action: LeadAction;
  reason: string;
  stops: Record<StopName, boolean>;
  // The feedback, answer, guidance or question that goes with the action.
  text?: string;
  // What the lead would do, when it asks the owner.
  recommendation?: string;
  // The jobs that replace a split one.
  jobs?: z.output<typeof plannedJob>[];
};

export function leadDecision(kind: LeadKind): z.ZodType<LeadDecision> {
  return z
    .object({
      action: z.enum(leadActions[kind] as readonly LeadAction[]),
      reason: z.string().trim().min(1).max(1_000),
      stops: answers,
      text: z.string().trim().min(1).max(4_000).optional(),
      recommendation: z.string().trim().min(1).max(1_000).optional(),
      jobs: z.array(plannedJob).min(2).max(5).optional(),
    })
    .strict()
    .superRefine((decision, context) => {
      const problem = (path: string, message: string) => context.addIssue({ code: "custom", path: [path], message });

      if (needsText.includes(decision.action) && !decision.text) {
        problem("text", `"${decision.action}" needs a text`);
      }

      if ((decision.action === "split") !== Boolean(decision.jobs)) {
        problem("jobs", "Jobs go with a split, and a split needs 2 to 5 of them");
      }

      const jobs = decision.jobs ?? [];

      if (jobs.some((job, index) => job.dependsOn.some((other) => other >= jobs.length || other === index))) {
        problem("jobs", "A job waits for one that is not in the list");
      } else if (hasCycle(jobs.map((job) => job.dependsOn))) {
        problem("jobs", "The jobs wait for each other in a loop");
      }
    });
}

export function stopsRaised(decision: LeadDecision): StopName[] {
  return stopNames.filter((name) => decision.stops[name]);
}

/** Plain words for the first thing wrong with a decision, to tell the agent what to fix. */
export function decisionProblem(error: z.ZodError): string {
  const issue = error.issues[0];

  return issue ? `${issue.path.join(".") || "decision"}: ${issue.message}` : "The decision is not valid";
}

export const maxLeadImages = 8;
// A 1 MB picture in base64.
export const maxLeadImageData = 1_400_000;

/** What a run is given to judge. The server collects it, so the agent needs no access of its own. */
export const leadMaterial = z
  .object({
    title: z.string().max(300),
    // A small change gets the short review.
    small: z.boolean(),
    sections: z.array(z.object({ heading: z.string().max(200), text: z.string().max(60_000) }).strict()).max(30),
    // The pull request's screenshots, base64. Each name becomes a file name in the lead's folder, so it is a plain one.
    images: z
      .array(z.object({ name: proofName, data: z.string().max(maxLeadImageData) }).strict())
      .max(maxLeadImages)
      .default([]),
  })
  .strict();
export type LeadMaterial = z.output<typeof leadMaterial>;
export type LeadMaterialInput = z.input<typeof leadMaterial>;
