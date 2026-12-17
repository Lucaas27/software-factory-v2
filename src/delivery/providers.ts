import { z } from "zod";
import { type ChangedFile, secretsNamed } from "../lead/stops.ts";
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
  check_runs: z
    .array(
      z.object({
        status: z.string(),
        conclusion: z.string().nullable(),
        name: z.string().optional(),
        output: z.object({ title: z.string().nullish(), summary: z.string().nullish() }).nullish(),
      }),
    )
    .max(100),
});
const githubCombinedStatus = z.object({
  state: z.string(),
  total_count: z.number().int(),
  statuses: z.array(z.object({ state: z.string(), context: z.string(), description: z.string().nullish() })).optional(),
});
const githubFiles = z.array(
  z.object({
    filename: z.string(),
    changes: z.number().int(),
    patch: z.string().optional(),
    status: z.string().optional(),
    previous_filename: z.string().optional(),
    sha: z.string().nullish(),
  }),
);
const githubFolder = z.array(z.object({ type: z.string(), path: z.string() }));
const githubContent = z.object({ encoding: z.string(), content: z.string() });
// A page of changed files holds their diffs, so it may be larger than other answers.
const maxFilesResponseBytes = 8 * 1024 * 1024;
const filesPerPage = 50;
const maxChangedFiles = 300;
const githubWorkflowRuns = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number().int(),
      status: z.string(),
      conclusion: z.string().nullable(),
      run_attempt: z.number().int(),
      run_started_at: z.string(),
    }),
  ),
});
// Ways a run can fail that trying again may fix. One a person cancelled, or that waits for a person, is not.
const retryableConclusions = new Set(["failure", "timed_out", "startup_failure"]);
// A second try that takes longer than this is no longer waited for.
const retryWaitMs = 60 * 60_000;

const failedConclusions = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]);
const passedConclusions = new Set(["success", "neutral", "skipped"]);

export { ProviderError };

/** One look at a pull request the factory wants merged. `waiting` means look again later. */
export type MergeStep =
  | { merged: true }
  | { merged: false; reason: string; conflicting?: true }
  | { waiting: string; unstable?: true };

export type CheckResults = {
  state: "running" | "passed" | "failed" | "none";
  failed: { name: string; summary: string }[];
  // Something neither passed nor failed, or there are more checks than one answer holds. Counts as failed.
  unclear?: true;
  // At least one failed, and others are still running.
  unfinished?: true;
};

/** The names of the checks that did not pass, with one for those GitHub gives no name for. */
export function failedNames({ state, failed, unclear }: CheckResults): string[] {
  const names = failed.map(({ name }) => name);

  return state === "failed" && (unclear || !names.length) ? [...names, "a check without a name"] : names;
}

/** A pull request as it is right now. */
export type PullLook = { state: "open" | "closed" | "merged"; headSha: string; conflicting: boolean };

export type ChangedFiles = {
  // Every changed file, or null when there are too many to read.
  files: ChangedFile[] | null;
  changedLines: number;
};

const repositoryPath = (target: PublishTarget) =>
  `repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}`;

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
    maxBytes = maxResponseBytes,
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

    if (bytes.byteLength > maxBytes) {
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
   * GitHub only. Looks once: squash-merges the pull request when every check on the exact head commit has passed and
   * GitHub reports the branch as cleanly mergeable. It never merges when the head changed, when no check reported,
   * when any check failed, or when branch rules (such as a required review) still block it. The merge request names
   * the head commit, so GitHub itself refuses if the branch moved in the meantime. `stillWanted` is asked right
   * before merging. Returns why it did not merge, or what it is still waiting for.
   */
  async tryMerge(
    target: PublishTarget,
    pull: { number: number; headSha: string; title: string; allowNoChecks?: boolean; allowedFailures?: string[] },
    stillWanted: () => boolean = () => true,
  ): Promise<MergeStep> {
    if (target.provider !== "github") {
      return { merged: false, reason: "Only GitHub pull requests are merged automatically." };
    }

    const repo = repositoryPath(target);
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

    // GitHub runs no pull request checks on a branch that conflicts, so waiting for them would never end.
    if (state.mergeable_state === "dirty") {
      return {
        merged: false,
        reason: "The pull request conflicts with the main branch, so it was not merged. Use Fix conflicts.",
        conflicting: true,
      };
    }

    const checks = await this.checks(target, pull.headSha);

    const allowed = failedNames(checks).every((name) => pull.allowedFailures?.includes(name));

    if (checks.state === "failed" && !allowed) {
      return {
        merged: false,
        reason: checks.unclear
          ? "The checks did not all pass, so the pull request was not merged."
          : "A check failed, so the pull request was not merged.",
      };
    }

    if (checks.state === "none" && !pull.allowNoChecks) {
      return { waiting: "No checks have reported yet" };
    }

    if (checks.state === "running" || checks.unfinished) {
      return { waiting: "Checks were still running" };
    }

    if (state.mergeable_state === "unknown") {
      return { waiting: "GitHub was still working out whether the branch can merge" };
    }

    // With a failed check it stays unstable, and there is nothing to wait for.
    const failedAnyway = checks.state === "failed" && state.mergeable_state === "unstable";

    // GitHub updates this a moment after the last check finishes, so it can still read unstable.
    if (state.mergeable_state === "unstable" && !failedAnyway) {
      return { waiting: "GitHub was still updating the branch's status", unstable: true };
    }

    if (state.mergeable_state !== "clean" && state.mergeable_state !== "has_hooks" && !failedAnyway) {
      return {
        merged: false,
        reason:
          state.mergeable_state === "blocked"
            ? `${checks.state === "passed" ? "Checks passed, but a" : "A"} branch rule (such as a required review or check) still blocks the merge.`
            : `Checks passed, but GitHub says the branch is not ready to merge (${state.mergeable_state}).`,
      };
    }

    if (!stillWanted()) {
      return { waiting: "The merge was cancelled" };
    }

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
  }

  /** GitHub only. How the checks of one commit stand. A failed one is known before the others have finished. */
  async checks(target: PublishTarget, headSha: string): Promise<CheckResults> {
    const commit = `${repositoryPath(target)}/commits/${headSha}`;
    const runs = githubCheckRuns.parse((await this.call("github", "GET", `${commit}/check-runs?per_page=100`)).json);
    const combined = githubCombinedStatus.parse((await this.call("github", "GET", `${commit}/status`)).json);
    const failed = [
      ...runs.check_runs
        .filter((run) => run.status === "completed" && run.conclusion && failedConclusions.has(run.conclusion))
        .map((run) => ({
          name: run.name ?? "A check",
          summary: [run.conclusion, run.output?.title, run.output?.summary].filter(Boolean).join(": ").slice(0, 2_000),
        })),
      ...(combined.statuses ?? [])
        .filter((status) => status.state === "failure" || status.state === "error")
        .map((status) => ({ name: status.context, summary: (status.description ?? status.state).slice(0, 2_000) })),
    ];

    const unfinished =
      runs.check_runs.some((run) => run.status !== "completed") ||
      (combined.total_count > 0 && combined.state === "pending") ||
      (combined.statuses ?? []).some((status) => status.state === "pending");

    if (failed.length || (["failure", "error"].includes(combined.state) && combined.total_count > 0)) {
      return { state: "failed", failed, ...(unfinished ? { unfinished } : {}) };
    }

    if (runs.total_count + combined.total_count === 0) {
      return { state: "none", failed };
    }

    if (unfinished) {
      return { state: "running", failed };
    }

    return runs.check_runs.every((run) => run.conclusion !== null && passedConclusions.has(run.conclusion)) &&
      runs.check_runs.length === runs.total_count
      ? { state: "passed", failed }
      : { state: "failed", failed, unclear: true };
  }

  /**
   * GitHub only. A check can fail for reasons that have nothing to do with the work, such as a broken download, so a
   * failed workflow run of this commit is started once more. True while there is a second try to wait for.
   */
  async retryFailedChecks(target: PublishTarget, headSha: string, now: number): Promise<boolean> {
    const actions = `${repositoryPath(target)}/actions/runs`;
    const { workflow_runs: runs } = githubWorkflowRuns.parse(
      (await this.call("github", "GET", `${actions}?head_sha=${headSha}&per_page=50`)).json,
    );
    let waiting = runs.some(
      (run) => run.run_attempt > 1 && run.status !== "completed" && now - Date.parse(run.run_started_at) < retryWaitMs,
    );

    for (const run of runs) {
      if (run.run_attempt === 1 && run.status === "completed" && retryableConclusions.has(run.conclusion ?? "")) {
        await this.call("github", "POST", `${actions}/${run.id}/rerun-failed-jobs`);
        waiting = true;
      }
    }

    return waiting;
  }

  /** GitHub only. */
  async look(target: PublishTarget, number: number): Promise<PullLook> {
    const pull = githubPullState.parse(
      (await this.call("github", "GET", `${repositoryPath(target)}/pulls/${number}`)).json,
    );

    return {
      state: pull.merged ? "merged" : pull.state === "open" ? "open" : "closed",
      headSha: pull.head.sha,
      conflicting: pull.mergeable_state === "dirty",
    };
  }

  /** GitHub only. What the pull request changes. GitHub leaves out the diff of a file that is too large or binary. */
  async changedFiles(target: PublishTarget, number: number): Promise<ChangedFiles> {
    const files: ChangedFile[] = [];
    let changedLines = 0;

    for (let page = 1; ; page += 1) {
      const found = githubFiles.parse(
        (
          await this.call(
            "github",
            "GET",
            `${repositoryPath(target)}/pulls/${number}/files?per_page=${filesPerPage}&page=${page}`,
            undefined,
            maxFilesResponseBytes,
          )
        ).json,
      );

      for (const file of found) {
        files.push({
          path: file.filename,
          // No diff and no changed lines is also how GitHub shows a file it takes for binary. Only a move is empty.
          patch: file.patch ?? (file.status === "renamed" && file.changes === 0 ? "" : null),
          ...(file.previous_filename ? { previousPath: file.previous_filename } : {}),
          ...(file.sha ? { sha: file.sha } : {}),
        });
        changedLines += file.changes;
      }

      if (files.length > maxChangedFiles) {
        return { files: null, changedLines };
      }

      if (found.length < filesPerPage) {
        return { files, changedLines };
      }
    }
  }

  /** GitHub only. The names of the secrets this branch's workflows already use. */
  async workflowSecrets(target: PublishTarget, branch: string): Promise<Set<string>> {
    const contents = (path: string) =>
      this.call(
        "github",
        "GET",
        `${repositoryPath(target)}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(branch)}`,
      );
    const names = new Set<string>();
    let folder: z.output<typeof githubFolder>;

    try {
      folder = githubFolder.parse((await contents(".github/workflows")).json);
    } catch (error) {
      if (error instanceof ProviderError && error.status === 404) {
        return names;
      }
      throw error;
    }

    for (const entry of folder.filter((item) => item.type === "file" && /\.ya?ml$/i.test(item.path)).slice(0, 50)) {
      const file = githubContent.parse((await contents(entry.path)).json);

      for (const name of secretsNamed(Buffer.from(file.content, "base64").toString("utf8"))) {
        names.add(name);
      }
    }

    return names;
  }

  /** GitHub only. Closes a pull request without merging it, saying why. Its branch is kept. */
  async close(target: PublishTarget, number: number, comment: string): Promise<void> {
    const repo = repositoryPath(target);

    await this.call("github", "POST", `${repo}/issues/${number}/comments`, { body: comment });
    await this.call("github", "PATCH", `${repo}/pulls/${number}`, { state: "closed" });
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
