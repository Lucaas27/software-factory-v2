import { z } from "zod";

export type PublishProvider = "github" | "bitbucket";

export type PublishTarget = {
  provider: PublishProvider;
  owner: string;
  name: string;
};

export type PullRequest = {
  number: number;
  url: string;
  headSha: string | null;
};

export class ProviderError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
  }
}

const apiRoots: Record<PublishProvider, string> = {
  github: "https://api.github.com/",
  bitbucket: "https://api.bitbucket.org/",
};
const maxResponseBytes = 1024 * 1024;
const requestTimeoutMs = 15_000;

const githubPull = z.object({
  number: z.number().int().positive(),
  html_url: z.string().url(),
  head: z.object({ sha: z.string().regex(/^[0-9a-f]{40,64}$/) }),
});
const bitbucketPull = z.object({
  id: z.number().int().positive(),
  links: z.object({ html: z.object({ href: z.string().url() }) }),
  source: z.object({ commit: z.object({ hash: z.string().regex(/^[0-9a-f]{12,64}$/) }).nullable() }).optional(),
});
const bitbucketPage = z.object({ values: z.array(bitbucketPull).max(50) });

export function remoteUrl(target: PublishTarget): string {
  const user = target.provider === "github" ? "x-access-token" : "x-token-auth";
  const host = target.provider === "github" ? "github.com" : "bitbucket.org";

  return `https://${user}@${host}/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}.git`;
}

/**
 * Minimal write client for opening pull requests. Hosts are fixed, redirects are errors, responses are bounded,
 * and error messages carry the status only, never a response body or the token.
 */
export class PullRequestClient {
  private readonly token: string;
  private readonly fetcher: typeof fetch;

  constructor(token: string, fetcher: typeof fetch = fetch) {
    if (!token || /[\s\0]/.test(token)) {
      throw new ProviderError("The publishing token is empty or malformed");
    }

    this.token = token;
    this.fetcher = fetcher;
  }

  private async call(
    provider: PublishProvider,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const signal = AbortSignal.timeout(requestTimeoutMs);
    let response: Response;

    try {
      response = await this.fetcher(new URL(path, apiRoots[provider]), {
        method,
        redirect: "error",
        signal,
        headers: {
          Accept: provider === "github" ? "application/vnd.github+json" : "application/json",
          Authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ProviderError(signal.aborted ? "The provider did not answer in time" : "The provider request failed");
    }

    const bytes = new Uint8Array(await response.arrayBuffer());

    if (bytes.byteLength > maxResponseBytes) {
      throw new ProviderError("The provider response was too large");
    }

    if (!response.ok && response.status !== 422) {
      throw new ProviderError(`The provider refused the request (HTTP ${response.status})`, response.status);
    }

    try {
      return { status: response.status, json: bytes.byteLength ? JSON.parse(new TextDecoder().decode(bytes)) : null };
    } catch {
      throw new ProviderError("The provider sent an unreadable response");
    }
  }

  /** Opens a pull request, or returns the open one that already exists for the branch. */
  async open(
    target: PublishTarget,
    input: { branch: string; base: string; title: string; description: string },
  ): Promise<PullRequest> {
    const owner = encodeURIComponent(target.owner);
    const name = encodeURIComponent(target.name);

    if (target.provider === "github") {
      const created = await this.call("github", "POST", `repos/${owner}/${name}/pulls`, {
        title: input.title,
        head: input.branch,
        base: input.base,
        body: input.description,
        maintainer_can_modify: false,
      });

      if (created.status === 422) {
        const existing = await this.call(
          "github",
          "GET",
          `repos/${owner}/${name}/pulls?state=open&head=${owner}:${encodeURIComponent(input.branch)}`,
        );
        const first = z.array(githubPull).max(30).parse(existing.json)[0];

        if (!first) {
          throw new ProviderError("GitHub rejected the pull request and none is open for this branch", 422);
        }

        return { number: first.number, url: first.html_url, headSha: first.head.sha };
      }

      const pull = githubPull.parse(created.json);

      return { number: pull.number, url: pull.html_url, headSha: pull.head.sha };
    }

    const base = `2.0/repositories/${owner}/${name}/pullrequests`;
    const created = await this.call("bitbucket", "POST", base, {
      title: input.title,
      description: input.description,
      source: { branch: { name: input.branch } },
      destination: { branch: { name: input.base } },
      close_source_branch: false,
    });

    if (created.status === 422) {
      throw new ProviderError("Bitbucket rejected the pull request", 422);
    }

    const pull = bitbucketPull.parse(created.json);

    return { number: pull.id, url: pull.links.html.href, headSha: pull.source?.commit?.hash ?? null };
  }
}
