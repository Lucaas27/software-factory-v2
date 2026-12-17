import { type PublishTarget, PullRequestClient } from "../delivery/providers.ts";
import { NEW_PROJECT_ID, type ProjectRepository } from "../goals/new-project.ts";
import { designMissing, designProblem, type GoalPlan, ProductApprovalError, productProblem } from "../goals/plan.ts";
import { BranchExistsError, CommitError, type CommitInput, commitFiles } from "../scm/github-commit.ts";
import { createGitHubRepository, RepositoryCreationError } from "../scm/github-create.ts";
import type { AuditRecord } from "../storage/audit.ts";
import type { DesignStore } from "../storage/designs.ts";
import { GoalNotFoundError, GoalStateError, type GoalStore } from "../storage/goals.ts";
import type { LeadStore } from "../storage/lead.ts";
import type { RepositoryStore } from "../storage/repositories.ts";
import type { TokenStore } from "../storage/tokens.ts";

// The one way a product is approved, from Slack or the dashboard. Only the owner reaches it: the lead's decisions
// never call it.

export type OpenedPullRequest = { url: string };

/** What an approval makes on GitHub, with the tokens read when it is made. */
export type ProductProjects = {
  create(repository: ProjectRepository): Promise<{ owner: string; name: string; defaultBranch: string }>;
  commit(input: CommitInput): Promise<{ sha: string }>;
  openPullRequest(
    target: PublishTarget,
    input: { branch: string; base: string; title: string; description: string },
  ): Promise<OpenedPullRequest>;
};

export type ProductApprovalDeps = {
  goals: Pick<GoalStore, "get" | "latestPlan" | "assertApprovable" | "assignRepository" | "approvePhases">;
  designs: Pick<DesignStore, "files" | "remove">;
  repositories: Pick<RepositoryStore, "get" | "ensure" | "setDeliveryMode">;
  lead: Pick<LeadStore, "setRepository">;
  log(entry: AuditRecord): void;
  createRepository: ProductProjects["create"];
  commit: ProductProjects["commit"];
  openPullRequest: ProductProjects["openPullRequest"];
};

const message = "docs: add the approved design";

/**
 * Approves a product's brief and goals. A new product gets its repository, public with the lead on, and the design
 * committed to `design/`; an existing repository gets the design in a pull request. The stored design is deleted
 * last, once the goals exist. A retry after a failure carries on from the repository already created.
 */
export async function approveProduct(
  deps: ProductApprovalDeps,
  goalId: string,
  plan: GoalPlan,
): Promise<{ goalIds: string[]; repository?: { owner: string; name: string }; pullRequest?: OpenedPullRequest }> {
  const goal = deps.goals.get(goalId);

  if (!goal) {
    throw new GoalNotFoundError();
  }

  deps.goals.assertApprovable(goalId);
  // The version sealed with the plan being approved: an older one the owner was not shown is never committed.
  const version = goal.design ? (deps.goals.latestPlan(goalId)?.designVersion ?? null) : null;

  if (goal.design === "new" && version === null) {
    throw new ProductApprovalError(designMissing);
  }

  // Checked here as the goals will check it, so nothing is made on GitHub for a plan they would refuse.
  const designed = goal.design === "new" || version !== null;
  const problem = designed ? designProblem(plan, goal.newProject === true) : productProblem(plan);

  if (problem) {
    throw new GoalStateError(problem);
  }

  let repositoryId = goal.repositoryId;
  let pullRequest: OpenedPullRequest | undefined;

  if (repositoryId === NEW_PROJECT_ID) {
    // A new product is public, whatever the plan says (owner, 2026-12-17).
    const created = await deps.createRepository({ ...plan.repository!, private: false });
    const repository = deps.repositories.ensure({ provider: "github", ...created });
    deps.repositories.setDeliveryMode(repository.id, "auto_merge");
    deps.lead.setRepository(repository.id, { enabled: true });
    // Saved before the commit, so a retry after a failure does not try to create the repository again.
    deps.goals.assignRepository(goalId, repository.id);
    repositoryId = repository.id;
    deps.log({
      action: "repository.created",
      summary: `Created ${created.owner}/${created.name} on GitHub for "${goal.title}"`,
      repositoryId,
    });
  }

  const repository = deps.repositories.get(repositoryId);

  if (!repository) {
    throw new ProductApprovalError("The goal's repository is no longer connected. Connect it again, then approve.");
  }

  if (version !== null) {
    if (repository.provider !== "github") {
      throw new ProductApprovalError("A design can only be added to a GitHub repository.");
    }

    const files = deps.designs
      .files(goalId, version)
      .map((file) => ({ path: `design/${file.path}`, bytes: file.bytes }));
    const target = { owner: repository.owner, name: repository.name };

    if (goal.design === "new") {
      await deps.commit({ ...target, branch: repository.defaultBranch, files, message });
    } else {
      const branch = `design/approved-${goalId.slice(0, 8)}`;

      try {
        await deps.commit({ ...target, branch, base: repository.defaultBranch, files, message });
      } catch (error) {
        // Made by an approval that failed after it: the files are there, so it carries on.
        if (!(error instanceof BranchExistsError)) {
          throw error;
        }
      }

      pullRequest = await deps.openPullRequest(
        { provider: "github", ...target },
        {
          branch,
          base: repository.defaultBranch,
          title: message,
          description: `The design approved in the factory for "${goal.title}". Its goals build to it.`,
        },
      );
    }
  }

  const goalIds = deps.goals.approvePhases(goalId, plan);
  deps.log({
    action: "goal.approved",
    summary: `Approved the product "${goal.title}": ${goalIds.length} goals`,
    repositoryId,
  });

  // Last: the goals read the design to know the first one checks the look.
  if (goal.design) {
    deps.designs.remove(goalId);
  }

  return {
    goalIds,
    ...(goal.design === "new" ? { repository: { owner: repository.owner, name: repository.name } } : {}),
    ...(pullRequest ? { pullRequest } : {}),
  };
}

/** The GitHub calls an approval makes. Tokens are read for each call, so one saved in Settings works at once. */
export function githubProjects(tokens: Pick<TokenStore, "read">, fetcher: typeof fetch = fetch): ProductProjects {
  // The signed-in account owns a new product's repository; publishing goes through the token jobs push with.
  const publishing = () => {
    const token = tokens.read("github_publish");

    if (!token) {
      throw new CommitError("Sign out and sign in with GitHub again, then approve.");
    }

    return token;
  };

  return {
    create: async (repository) => {
      const token = tokens.read("github_account");

      if (!token) {
        throw new RepositoryCreationError("Sign out and sign in with GitHub again, then approve.");
      }

      return createGitHubRepository(repository, token, fetcher);
    },
    commit: async (input) => commitFiles(input, publishing(), fetcher),
    openPullRequest: async (target, input) => ({
      url: (await new PullRequestClient(publishing(), fetcher).open(target, input)).url,
    }),
  };
}
