import { NEW_PROJECT_ID } from "../goals/new-project.ts";
import type { AuditRecord } from "../storage/audit.ts";
import type { Goal, GoalStore } from "../storage/goals.ts";
import type { RepositoryStore } from "../storage/repositories.ts";
import type { SettingsStore } from "../storage/settings.ts";

export type StartProductDeps = {
  goals: Pick<GoalStore, "create">;
  repositories: Pick<RepositoryStore, "list">;
  settings: Pick<SettingsStore, "get">;
  log(entry: AuditRecord): void;
};

export const noAgent = "No agent is switched on. Switch one on in the dashboard's Settings first.";

/**
 * Starts a goal the owner approves as a design or a brief: a new product, or work on a repository the factory has.
 * Slack and the command line both come here, so a goal is the same whichever it was asked from.
 */
export function startProduct(
  deps: StartProductDeps,
  { name, description, from }: { name: string; description: string; from: string },
): { goal: Goal; repository: string | null } | { problem: string } {
  const provider = deps.settings.get().enabledProviders[0];
  const title = description.trim().split("\n")[0].trim().slice(0, 120);
  const named = name.toLowerCase();

  // Before the repositories: a repository called new is still reached as owner/new.
  if (named === "new") {
    if (!provider) {
      return { problem: noAgent };
    }

    const goal = deps.goals.create({
      repositoryId: NEW_PROJECT_ID,
      title,
      description: description.trim(),
      provider,
      product: true,
      design: "new",
    });
    deps.log({ action: "goal.created", summary: `Started designing a new product from ${from}: ${title}` });

    return { goal, repository: null };
  }

  const all = deps.repositories.list();
  const matching = all.filter(
    (repository) =>
      repository.name.toLowerCase() === named || `${repository.owner}/${repository.name}`.toLowerCase() === named,
  );

  if (matching.length !== 1) {
    const names = all.map((repository) => `• ${repository.owner}/${repository.name}`).join("\n");

    return {
      problem: `I ${matching.length ? "know more than one" : "don't know a"} repository called that. Use one of these:\n${names}`,
    };
  }

  const [repository] = matching;

  if (!provider) {
    return { problem: noAgent };
  }

  // Designed only when the repository has screens: the planner decides, and a plan without a design is a brief.
  const goal = deps.goals.create({
    repositoryId: repository.id,
    title,
    description: description.trim(),
    provider,
    product: true,
    design: "existing",
  });
  deps.log({
    action: "goal.created",
    summary: `Set a product goal from ${from}: ${title}`,
    repositoryId: repository.id,
  });

  return { goal, repository: `${repository.owner}/${repository.name}` };
}
