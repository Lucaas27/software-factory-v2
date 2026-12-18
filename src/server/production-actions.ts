import { branchHead, dispatchWorkflow } from "../scm/github-secrets.ts";
import type { TokenStore } from "../storage/tokens.ts";
import { accountToken } from "./product-approval.ts";

// The two GitHub calls behind the production buttons. They use the token from the owner's sign-in, the same one that
// starts staging's setup when a product is approved. The token is read for each call and never kept or logged.

export function githubProduction(tokens: Pick<TokenStore, "read">, fetcher: typeof fetch = fetch) {
  return {
    head: (target: { owner: string; name: string; branch: string }) =>
      branchHead(target, accountToken(tokens), fetcher),
    dispatch: (input: {
      owner: string;
      name: string;
      workflow: string;
      ref: string;
      inputs?: Record<string, string>;
    }) => dispatchWorkflow(input, accountToken(tokens), fetcher),
  };
}
