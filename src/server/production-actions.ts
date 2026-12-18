import type { ChecklistGithub } from "../releases/app-checklist.ts";
import { githubCommits } from "../releases/commits.ts";
import {
  ActionsSecretError,
  branchHead,
  dispatchWorkflow,
  latestWorkflowRun,
  listActionsSecretNames,
} from "../scm/github-secrets.ts";
import type { TokenStore } from "../storage/tokens.ts";
import { accountToken } from "./product-approval.ts";

// The two GitHub calls behind the production buttons. They use the token from the owner's sign-in, the same one that
// starts staging's setup when a product is approved. The token is read for each call and never kept or logged.

export function githubProduction(tokens: Pick<TokenStore, "read">, fetcher: typeof fetch = fetch) {
  return {
    head: (target: { owner: string; name: string; branch: string }) =>
      branchHead(target, accountToken(tokens), fetcher),
    baseline: async (target: { owner: string; name: string; sha: string }) => {
      try {
        const found = await githubCommits({ token: accountToken(tokens), fetcher }).comments(
          target.owner,
          target.name,
          target.sha,
        );

        return found.reduce((highest, comment) => Math.max(highest, comment.id ?? 0), 0);
      } catch (error) {
        if (error instanceof ActionsSecretError) {
          throw error;
        }

        throw new ActionsSecretError("GitHub could not be reached. Try again.");
      }
    },
    dispatch: (input: {
      owner: string;
      name: string;
      workflow: string;
      ref: string;
      inputs?: Record<string, string>;
    }) => dispatchWorkflow(input, accountToken(tokens), fetcher),
  };
}

/** The reads behind the setup checklist, with the owner's sign-in token. Secret names only; no value is asked for. */
export function githubChecklist(tokens: Pick<TokenStore, "read">, fetcher: typeof fetch = fetch): ChecklistGithub {
  const commits = () => githubCommits({ token: accountToken(tokens), fetcher });

  return {
    secretNames: (owner, name) => listActionsSecretNames({ owner, name }, accountToken(tokens), fetcher),
    recentCommits: (owner, name, branch, limit) => commits().recent(owner, name, branch, limit),
    file: (owner, name, path, commit) => commits().file(owner, name, path, commit),
    latestRun: (owner, name, workflow) => latestWorkflowRun({ owner, name, workflow }, accountToken(tokens), fetcher),
    comments: (owner, name, commit) => commits().comments(owner, name, commit),
  };
}
