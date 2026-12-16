import { z } from "zod";
import { effortName, modelName } from "../agents/model-names.ts";
import { type ChangeType, changeType, defaultChangeType } from "../delivery/conventional.ts";

export const maxDependencies = 10;

const githubIssue = z
  .object({
    provider: z.literal("github"),
    id: z.string().trim().min(1).max(200),
    url: z.string().url().max(2048),
  })
  .strict();

// Bidirectional and invisible characters could make a Slack line read differently from what was typed.
const unsafeSummaryCharacters = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

/** One line a person wrote on purpose to be shown in Slack. Empty counts as not given. */
export const slackSummary = z
  .string()
  .trim()
  .max(120)
  .refine(
    (value) => !unsafeSummaryCharacters.test(value),
    "Use one plain line, with no line breaks or hidden characters",
  );

export const jobInput = z
  .object({
    repositoryId: z.string().trim().min(1).max(200),
    title: z.string().trim().min(1).max(300),
    description: z.string().max(100_000),
    provider: z.enum(["claude", "codex", "copilot"]),
    workerId: z.string().trim().min(1).max(200).nullable(),
    changeType: changeType.default(defaultChangeType),
    // Jobs that must be done before a worker may claim this one.
    dependsOn: z
      .array(z.string().uuid())
      .max(maxDependencies)
      .refine((ids) => new Set(ids).size === ids.length, "Each dependency may be listed once")
      .default([]),
    // Queued but not claimed until a person releases it. Imported issues start held.
    held: z.boolean().default(false),
    externalIssue: githubIssue.optional(),
    // Shown in Slack alerts when it is given. Never made from the title, description or anything else.
    slackSummary: slackSummary.optional(),
    // Left out, the agent uses its own default.
    model: modelName.optional(),
    effort: effortName.optional(),
  })
  .strict();

/** The agent a job or goal is given instead of the one it had. Left out, model and effort are the default. */
export const agentChoice = jobInput.pick({ provider: true, model: true, effort: true }).strict();

export const manualJobInput = jobInput.omit({ externalIssue: true });
export const githubSnapshotInput = jobInput.extend({ externalIssue: githubIssue });

export type JobInput = z.input<typeof jobInput>;
export type ManualJobInput = z.input<typeof manualJobInput>;

export const jobState = z.enum([
  "queued",
  "claimed",
  "working",
  "waiting",
  "verifying",
  "ready",
  "done",
  "failed",
  "stopped",
  "interrupted",
]);

export type JobState = z.infer<typeof jobState>;

export class InvalidJobTransitionError extends Error {
  constructor(from: JobState, to: JobState) {
    super(`Invalid job transition: ${from} to ${to}`);
    this.name = "InvalidJobTransitionError";
  }
}

const transitions: Record<JobState, readonly JobState[]> = {
  queued: ["claimed", "stopped"],
  claimed: ["working", "failed", "stopped", "interrupted"],
  working: ["waiting", "verifying", "failed", "stopped", "interrupted"],
  waiting: ["working", "failed", "stopped", "interrupted"],
  verifying: ["working", "ready", "failed", "stopped", "interrupted"],
  ready: ["done", "working", "queued", "stopped"],
  done: [],
  failed: ["queued"],
  stopped: ["queued"],
  interrupted: ["queued", "stopped"],
};

export function canTransition(from: JobState, to: JobState): boolean {
  return transitions[from].includes(to);
}

/** A job another job is still waiting for. Shown in the dashboard; never part of the stored job. */
export type JobWaitsFor = {
  id: string;
  number: number;
  title: string;
  state: JobState;
  // Set when the job is done and only its pull request still has to be merged.
  unmergedPullRequest?: number;
  // That pull request was closed without being merged, so the wait will not end on its own.
  pullRequestClosed?: boolean;
};

export type Job = {
  id: string;
  // The short number shown to people. Given by the database when the job is saved.
  number?: number;
  repositoryId: string;
  title: string;
  description: string;
  provider: "claude" | "codex" | "copilot";
  workerId: string | null;
  changeType: ChangeType;
  model?: string;
  effort?: string;
  state: JobState;
  version: number;
  createdAt: string;
  // Added by the API: when the job last changed state or had a progress note.
  updatedAt?: string;
  // Added by the API while the lead agent has a run open for the job.
  leadRun?: "queued" | "running";
  // Added by the API when listing or reading a job. Empty or absent when nothing is unmet.
  waitsFor?: JobWaitsFor[];
  // True once a person has put the finished job away.
  archived?: boolean;
  // Added by the API: the number of the job's pull request while it conflicts with the default branch.
  conflictingPullRequest?: number;
  // Added by the API. True while the server waits for checks to merge the job's pull request by itself.
  mergePending?: boolean;
  // Added by the API. True while a person has not released the job; workers do not claim it.
  held?: boolean;
  // Added by the API. The agent asked something and gave its place back meanwhile: the job waits for the answer.
  parked?: boolean;
  // Added by the API. The lead agent deals with this job, so it does not wait for a person.
  withLead?: boolean;
};

export type JobEvent = {
  sequence: number;
  type: "created" | "state_changed";
  data: { from: JobState; to: JobState } | null;
  createdAt: string;
};

export const listJobsInput = z
  .object({
    limit: z.number().int().min(1).max(100).default(50),
    repositoryId: z.string().min(1).max(200).optional(),
    // False lists current jobs, true the archived ones.
    archived: z.boolean().default(false),
    cursor: z
      .object({
        createdAt: z.iso.datetime({ precision: 3 }),
        id: z.string().uuid(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ListJobsInput = z.input<typeof listJobsInput>;

export type JobPage = {
  jobs: Job[];
  nextCursor: { createdAt: string; id: string } | null;
};

/** How a job is referred to in short: "#12", or its title when it has no number yet. */
export function jobRef(job: { number?: number; title: string }): string {
  return job.number ? `#${job.number}` : job.title;
}
