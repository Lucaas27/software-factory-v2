import type { ChecklistGithub, ChecklistWatching } from "../releases/app-checklist.ts";
import { cloudflareRead } from "../releases/cloudflare-read.ts";
import { githubCommits } from "../releases/commits.ts";
import { expoRead } from "../releases/expo-read.ts";
import {
  ActionsSecretError,
  dispatchWorkflow,
  latestWorkflowRun,
  listActionsSecretNames,
} from "../scm/github-secrets.ts";
import type { ProductionWatchStore } from "../storage/production-watch.ts";
import type { TokenStore } from "../storage/tokens.ts";
import { accountToken } from "./product-approval.ts";

// The two GitHub calls behind the production buttons. They use the token from the owner's sign-in, the same one that
// starts staging's setup when a product is approved. The token is read for each call and never kept or logged.

export function githubProduction(tokens: Pick<TokenStore, "read">, fetcher: typeof fetch = fetch) {
  return {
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

/** The reads behind the watching items. The factory's own read tokens are looked up here and never leave this function. */
export function watchingChecklist(
  tokens: Pick<TokenStore, "read">,
  watch: Pick<ProductionWatchStore, "uptime">,
  fetcher: typeof fetch = fetch,
): ChecklistWatching {
  const cloudflare = tokens.read("cloudflare_read");
  const expo = tokens.read("expo_read");

  return {
    cloudflare: cloudflare ? () => cloudflareRead({ token: cloudflare, fetcher }).account() : null,
    expo: expo ? () => expoRead({ token: expo, fetcher }).usage() : null,
    reviewContact: () => tokens.read("app_review_contact"),
    uptime: (repositoryId, target) => watch.uptime(repositoryId, target),
  };
}
