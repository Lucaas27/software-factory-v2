import { z } from "zod";
import type { DeliveryMode } from "../delivery/policy.ts";
import type { agentChoice } from "../jobs/model.ts";
import { maxRepositoryPlaybookLength } from "../playbook/catalog.ts";

const owner = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const name = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/)
  .refine((value) => value !== "." && value !== "..");

const branch = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (value) =>
      !/[\u0000-\u0020\u007f~^:?*[\]\\]/.test(value) &&
      !value.startsWith("-") &&
      !value.includes("..") &&
      !value.includes("@{") &&
      value !== "@" &&
      value
        .split("/")
        .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock")),
    "Invalid Git branch name",
  );

export const repositoryInput = z
  .object({
    provider: z.enum(["github", "bitbucket"]),
    owner,
    name,
    defaultBranch: branch,
  })
  .strict();

export const repositoryId = z.string().uuid();

export const repositoryPlaybook = z
  .string()
  .max(maxRepositoryPlaybookLength)
  .refine((value) => !value.includes("\u0000"), "No NUL characters");

// Shell commands a worker runs in the job's checkout after the agent finishes, for example "npm ci && npm test".
export const repositoryChecks = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine((value) => !/[\u0000\r\n]/.test(value), "One line per command"),
  )
  .max(10);

export type RepositoryInput = z.input<typeof repositoryInput>;

export const listRepositoriesInput = z
  .object({
    limit: z.number().int().min(1).max(100).default(50),
    cursor: repositoryId.toLowerCase().optional(),
  })
  .strict();

export type ListRepositoriesInput = z.input<typeof listRepositoriesInput>;

export type Repository = z.output<typeof repositoryInput> & {
  id: string;
  createdAt: string;
  // null follows the global default in the execution settings.
  deliveryMode: DeliveryMode | null;
  // A disabled repository keeps its history but is hidden from the dashboard's repository dropdown.
  enabled: boolean;
  // Cuts a release by itself after each finished goal and when something has waited a week.
  autoRelease: boolean;
  // Quality gates: every command must exit 0 before a job reaches Review.
  checks: string[];
  // Instructions from the Playbooks page for every job in this repository.
  playbook: string;
  // The lead agent decides here by itself. Only where finished work merges by itself.
  lead: boolean;
  // The agent the lead uses here. null is the one a new job would get.
  leadAgent: z.output<typeof agentChoice> | null;
};

export type RepositoryPage = {
  repositories: Repository[];
  nextCursor: string | null;
};

export class RepositoryConflictError extends Error {
  constructor() {
    super("Repository is already registered");
    this.name = "RepositoryConflictError";
  }
}
