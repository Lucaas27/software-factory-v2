import { z } from "zod";
import { plainWriting } from "../agents/plain-writing.ts";

// A goal for a project that has no repository yet. The planner talks it through first, then writes a plan that names
// the repository. The factory creates the repository when the person approves. Keep this type-strip and browser safe.

/** Stands in for the repository of a new project until the factory creates it. */
export const NEW_PROJECT_ID = "00000000-0000-4000-8000-000000000000";
export const maxReply = 12_000;

export const projectRepository = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9._-]+$/, "Use letters, digits, dots, dashes or underscores")
      .refine((value) => value !== "." && value !== "..", "Choose another name"),
    description: z.string().trim().max(350).default(""),
    private: z.boolean().default(true),
    // Every app has its web app: its front page sends people to the store. A plan sets false only to leave it out.
    web: z.boolean().default(true),
    // Every app also has a phone app. A plan sets false only for a product that is its web app alone.
    mobile: z.boolean().default(true),
    // The name people see under the app icon and in the store. Without it the goal's title is used, which comes from
    // the first line of the owner's request and can be a whole sentence.
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(30)
      .regex(/^[^\r\n]+$/, "Keep the name on one line")
      .optional(),
  })
  .strict();

export type ProjectRepository = z.output<typeof projectRepository>;

/** What a new project's plan needs beyond any other plan, in plain words, or null when it has it. */
export function newProjectProblem(plan: {
  repository?: ProjectRepository;
  jobs: { dependsOn: number[] }[];
}): string | null {
  if (!plan.repository) {
    return "repository: a new project needs a repository name";
  }

  if (!plan.repository.mobile && !plan.repository.web) {
    return "repository: a product with no phone app needs its web app";
  }

  return plan.jobs[0]?.dependsOn.length
    ? "jobs.0.dependsOn: the first job sets up the project, so it cannot wait for another"
    : null;
}

export const noRepository =
  "There is no repository yet and your working folder is empty: it only holds your notes to the " +
  "factory. Do not create files for the project, and do not try to create a repository.";

export function discussionPrompt(goal: { title: string; description: string }, conversation = ""): string {
  return [
    "You are helping a person shape a new project before anything is planned or built.",
    noRepository,
    "Do not write a plan yet. Reply to the person in plain, short words: say what you understand, then ask the few " +
      "questions that would change what gets built (who it is for, what the first version must do, which " +
      "technology). Suggest an answer for each so they can simply agree. Do not ask what they already told you. " +
      'When nothing important is left open, say so and tell them to tap "Write the plan".',
    plainWriting,
    "Write your reply, in Markdown, to the file named in the FACTORY_REPLY_FILE environment variable, then finish.",
    `# New project: ${goal.title}`,
    goal.description,
    conversation && `# Conversation so far\n\n${conversation}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const newProjectPlanRules = [
  "This is a new project. " + noRepository,
  'Add a "repository" object to the plan: { "name": "short-kebab-case", "description": "one line", ' +
    '"private": true }. Keep it private unless the person asked for public.',
  "The first job sets up the project: its structure, a test runner and automated checks that run on pull requests, " +
    "and a README. The repository will hold only a README when it starts. Later jobs build on it.",
].join("\n\n");
