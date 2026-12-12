import { z } from "zod";
import { ProviderError } from "./provider-error.ts";
import { type PublishedScreenshot, publishScreenshotBranch, type Screenshot } from "./screenshots.ts";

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
const githubPullState = z.object({
  state: z.string(),
  merged: z.boolean().optional(),
  draft: z.boolean().optional(),
  mergeable_state: z.string(),
  head: z.object({ sha: z.string() }),
});
const githubCheckRuns = z.object({
  total_count: z.number().int(),
  check_runs: z.array(z.object({ status: z.string(), conclusion: z.string().nullable() })).max(100),
});
const githubCombinedStatus = z.object({ state: z.string(), total_count: z.number().int() });
const failedConclusions = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]);
const passedConclusions = new Set(["success", "neutral", "skipped"]);

export { ProviderError };

export type MergeOutcome = { merged: true } | { merged: false; reason: string };

export type MergeOptions = {
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export function remoteUrl(target: PublishTarget): string {
  const user = target.provider === "github" ? "x-access-token" : "x-token-auth";
  const host = target.provider === "github" ? "github.com" : "bitbucket.org";

  return `https://${user}@${host}/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}.git`;
}

/**
 * Minimal write client for opening pull requests. Hosts are fixed, redirects are errors, responses are bounded,
 * and error messages carry the status only, never a response body or the token.
 */
// How many times a branch that reads unstable after every check passed is looked at again before giving up.
const maxUnstableReads = 6;

export class PullRequestClient {
  private readonly token: string;
  private readonly fetcher: typeof fetch;

  // Waits before each new try of a request that failed to reach the host or got a gateway error.
  private readonly retryDelaysMs: readonly number[];

  constructor(token: string, fetcher: typeof fetch = fetch, retryDelaysMs: readonly number[] = [500, 2_000]) {
    if (!token || /[\s\0]/.test(token)) {
      throw new ProviderError("The publishing token is empty or malformed");
    }

    this.token = token;
    this.fetcher = fetcher;
    this.retryDelaysMs = retryDelaysMs;
  }

  private async call(
    provider: PublishProvider,
    method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    let response: Response | undefined;

    // A host that cannot be reached for a moment (a container that has just started) or a gateway error is
    // tried again. Opening a pull request twice is safe: the second answer is "already exists" (422).
    for (let attempt = 0; response === undefined; attempt += 1) {
      const signal = AbortSignal.timeout(requestTimeoutMs);
      const wait = this.retryDelaysMs[attempt];
      let cause: string | undefined;

      try {
        const reply = await this.fetcher(new URL(path, apiRoots[provider]), {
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

        if (![502, 503, 504].includes(reply.status) || wait === undefined) {
          response = reply;
          break;
        }
        await reply.arrayBuffer().catch(() => undefined);
      } catch (error) {
        if (signal.aborted) {
          throw new ProviderError("The provider did not answer in time");
        }
        const code = (error as { cause?: { code?: unknown } }).cause?.code;
        cause = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : "";

        if (wait === undefined) {
          throw new ProviderError(`The provider request failed${cause}`);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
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

  /** GitHub only. Puts these screenshots on their own branch and says where each can be seen. */
  async publishScreenshots(
    target: PublishTarget,
    folder: string,
    files: readonly Screenshot[],
    now?: number,
  ): Promise<PublishedScreenshot[]> {
    return publishScreenshotBranch(
      async (method, path, body) => {
        const reply = await this.call("github", method, path, body);
        // 422 is let through for pull requests that already exist; here it means the write was refused.
        if (reply.status === 422) {
          throw new ProviderError("The provider refused the screenshots (HTTP 422)", 422);
        }
        return reply;
      },
      target,
      folder,
      files,
      now,
    );
  }

  /**
   * GitHub only. Deletes the branch of a merged pull request. It is kept when the pull request was not merged,
   * comes from another repository, or the branch has commits the merge did not include.
   */
  async deleteMergedBranch(target: PublishTarget, number: number): Promise<void> {
    if (target.provider !== "github") {
      return;
    }

    const repository = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}`;
    const pull = (await this.call("github", "GET", `${repository}/pulls/${number}`)).json as {
      merged?: boolean;
      head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
    } | null;
    const head = pull?.head;
    const own = `${target.owner}/${target.name}`.toLowerCase();

    if (!pull?.merged || !head?.ref || head.repo?.full_name?.toLowerCase() !== own) {
      return;
    }

    const ref = head.ref.split("/").map(encodeURIComponent).join("/");

    try {
      const current = (await this.call("github", "GET", `${repository}/git/ref/heads/${ref}`)).json as {
        object?: { sha?: string };
      } | null;

      if (current?.object?.sha === head.sha) {
        await this.call("github", "DELETE", `${repository}/git/refs/heads/${ref}`);
      }
    } catch (error) {
      // Already gone, for example because the repository deletes merged branches itself.
      if (!(error instanceof ProviderError && error.status === 404)) {
        throw error;
      }
    }
  }

  /**
   * GitHub only. Squash-merges the pull request once every check on the exact head commit has passed and GitHub
   * reports the branch as cleanly mergeable. It never merges when the head changed, when no check reported, when
   * any check failed, or when branch rules (such as a required review) still block it. The merge request names the
   * head commit, so GitHub itself refuses if the branch moved in the meantime. Returns why it did not merge.
   */
  async mergeWhenChecksPass(
    target: PublishTarget,
    pull: { number: number; headSha: string; title: string },
    options: MergeOptions = {},
  ): Promise<MergeOutcome> {
    if (target.provider !== "github") {
      return { merged: false, reason: "Only GitHub pull requests are merged automatically." };
    }

    const owner = encodeURIComponent(target.owner);
    const name = encodeURIComponent(target.name);
    const waitMs = options.waitMs ?? 15 * 60_000;
    const pollMs = options.pollMs ?? 15_000;
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const now = options.now ?? Date.now;
    const deadline = now() + waitMs;
    const repo = `repos/${owner}/${name}`;
    let lastWait = "Checks were still running";
    let unstableReads = 0;

    for (;;) {
      const state = githubPullState.parse((await this.call("github", "GET", `${repo}/pulls/${pull.number}`)).json);

      if (state.merged) {
        return { merged: true };
      }

      if (state.state !== "open" || state.draft) {
        return { merged: false, reason: "The pull request is closed or still a draft." };
      }

      if (state.head.sha !== pull.headSha) {
        return { merged: false, reason: "The branch changed after the work was delivered, so it was not merged." };
      }

      const runs = githubCheckRuns.parse(
        (await this.call("github", "GET", `${repo}/commits/${pull.headSha}/check-runs?per_page=100`)).json,
      );
      const combined = githubCombinedStatus.parse(
        (await this.call("github", "GET", `${repo}/commits/${pull.headSha}/status`)).json,
      );

      if (
        runs.check_runs.some(
          (run) => run.status === "completed" && run.conclusion && failedConclusions.has(run.conclusion),
        ) ||
        (["failure", "error"].includes(combined.state) && combined.total_count > 0)
      ) {
        return { merged: false, reason: "A check failed, so the pull request was not merged." };
      }

      const total = runs.total_count + combined.total_count;
      const running =
        runs.check_runs.some((run) => run.status !== "completed") ||
        (combined.total_count > 0 && combined.state === "pending");
      const allPassed =
        runs.check_runs.every((run) => run.conclusion !== null && passedConclusions.has(run.conclusion)) &&
        runs.check_runs.length === runs.total_count;

      if (total === 0) {
        lastWait = "No checks have reported yet";
      } else if (running) {
        lastWait = "Checks were still running";
      } else if (!allPassed) {
        return { merged: false, reason: "The checks did not all pass, so the pull request was not merged." };
      } else if (state.mergeable_state === "clean" || state.mergeable_state === "has_hooks") {
        try {
          await this.call("github", "PUT", `${repo}/pulls/${pull.number}/merge`, {
            sha: pull.headSha,
            merge_method: "squash",
            commit_title: pull.title,
          });
        } catch (error) {
          if (error instanceof ProviderError && (error.status === 405 || error.status === 409)) {
            return { merged: false, reason: "GitHub refused the merge, for example because the branch changed." };
          }

          throw error;
        }

        return { merged: true };
      } else if (state.mergeable_state === "unknown") {
        lastWait = "GitHub was still working out whether the branch can merge";
      } else if (state.mergeable_state === "unstable" && unstableReads++ < maxUnstableReads) {
        // GitHub updates this a moment after the last check finishes, so it can still read unstable.
        lastWait = "GitHub was still updating the branch's status";
      } else {
        return {
          merged: false,
          reason:
            state.mergeable_state === "blocked"
              ? "Checks passed, but a branch rule (such as a required review) still blocks the merge."
              : `Checks passed, but GitHub says the branch is not ready to merge (${state.mergeable_state}).`,
        };
      }

      if (now() + pollMs >= deadline) {
        return { merged: false, reason: `${lastWait} when the factory stopped waiting.` };
      }

      await sleep(pollMs);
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
