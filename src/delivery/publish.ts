import { setTimeout as sleep } from "node:timers/promises";
import { secretRefusal } from "../storage/undelivered.ts";
import { type LocalWorkspace, listWorkspaceCommits, runGit, type WorkspaceCommit } from "../workspaces/local.ts";
import { type ChangeType, pullRequestTitle } from "./conventional.ts";
import type { DeliveryMode } from "./policy.ts";
import { ProviderError, type PublishTarget, PullRequestClient, remoteUrl } from "./providers.ts";
import type { DeliveryReport } from "./report.ts";
import { type Screenshot, screenshotSection } from "./screenshots.ts";

export type DeliveryJob = {
  id: string;
  title: string;
  description: string;
  changeType: ChangeType;
  // GitHub issues the job covers. Merging a pull request that says "Closes #5" closes the issue.
  issues?: readonly { number: number; closes: boolean }[];
};

export type DeliveryRequest = {
  // An open pull request to push to. `rework` means the task was carried on there; otherwise conflicts were resolved.
  existing?: { branch: string; pullRequestUrl: string; pullRequestNumber: number; rework?: boolean };
  job: DeliveryJob;
  generation: number;
  workspace: LocalWorkspace;
  target: PublishTarget & { defaultBranch: string };
  mode: Exclude<DeliveryMode, "manual">;
  // Held by the worker only. Agents never receive it.
  token: string;
  askpass: string;
  identity?: { name: string; email: string };
  fetcher?: typeof fetch;
  git?: typeof runGit;
  /**
   * The factory's own copy of the repository, and where the commits are handed over. Used when the checkout belongs to
   * the agent user: the token is only ever used in the factory's copy.
   */
  outbox?: { repository: string; bundlePath: string };
  /** Repository secrets by name. Work with one of their values in a commit is not pushed. */
  secrets?: Readonly<Record<string, string>>;
  /** The waits before a failed push is tried again. */
  pushRetryDelaysMs?: readonly number[];
  listCommits?: (workspace: LocalWorkspace) => Promise<WorkspaceCommit[]>;
  /** Images the agent saved to show the change, for the pull request to display. */
  screenshots?: readonly Screenshot[];
};

// Settings in the shared repository config that could redirect a push or run code while it happens.
const unsafeConfigKey = new RegExp(
  [
    "^url\\.",
    "^credential\\.",
    "^https?\\.",
    "^protocol\\.",
    "^include",
    "^alias\\.",
    "^filter\\.",
    "^gpg\\.",
    "^ssh\\.",
    "^core\\.(sshcommand|gitproxy|askpass|fsmonitor|hookspath|editor|pager)$",
    "^remote\\..*\\.(pushurl|proxy|proxyauthmethod|uploadpack|receivepack|vcs|promisor)$",
  ].join("|"),
  "i",
);

/** Names of configuration keys that make pushing with a credential unsafe. Values are never returned. */
export function unsafeConfigKeys(listing: string): string[] {
  return listing
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.split("\n", 1)[0])
    .filter((key) => unsafeConfigKey.test(key));
}

// Anything but an explicit "no" counts as on, so the settings are read whenever Git might apply them.
function usesWorktreeConfig(listing: string): boolean {
  const values = listing
    .split("\0")
    .map((entry) => entry.split("\n"))
    .filter(([key]) => key.toLowerCase() === "extensions.worktreeconfig")
    .map(([, value]) => value);
  const last = values.at(-1);

  return values.length > 0 && !["false", "no", "off", "0", ""].includes(last?.trim().toLowerCase() ?? "true");
}

function redact(message: string, token: string): string {
  return message.split(token).join("[redacted]").slice(0, 300);
}

/** The names of the secrets whose value is in any commit of the work, including one a later commit removed. */
async function leakedSecrets(
  git: typeof runGit,
  request: DeliveryRequest,
  repository: string,
  tip: string,
): Promise<string[]> {
  // Very short values would match by chance.
  const secrets = Object.entries(request.secrets ?? {}).filter(([, value]) => value.length >= 8);

  if (!secrets.length) {
    return [];
  }

  const history = await git(
    repository,
    ["log", "-p", "--text", "--diff-merges=first-parent", "--format=%B", `${request.workspace.commit}..${tip}`],
    { maxBuffer: 64 * 1024 * 1024 },
  );

  return secrets.filter(([, value]) => history.includes(value)).map(([name]) => name);
}

/** What Git said about a failed command, without the token or any sign-in inside a URL. */
function gitReason(error: unknown, token: string): string {
  const stderr = (error as { cause?: { stderr?: unknown } } | undefined)?.cause?.stderr;
  const lines = String(stderr ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^(fatal:|error:|remote:|! )/.test(line));

  return redact(lines.join(" ").replace(/:\/\/[^/@\s]+@/g, "://"), token).slice(0, 250);
}

export function pullRequestBody(job: DeliveryJob, generation: number): string {
  const description = job.description.trim().slice(0, 4000);

  return [
    description || job.title,
    "",
    ...(job.issues?.length
      ? [...job.issues.map((issue) => `${issue.closes ? "Closes" : "Part of"} #${issue.number}`), ""]
      : []),
    `Opened by the software factory for job \`${job.id}\`, attempt ${generation}.`,
  ].join("\n");
}

/** Saves the screenshots and returns the description's part showing them. Never a reason not to open the request. */
async function screenshotsFor(client: PullRequestClient, request: DeliveryRequest): Promise<string> {
  if (!request.screenshots?.length || request.target.provider !== "github") {
    return "";
  }

  try {
    const folder = `${request.job.id.slice(0, 8)}-${request.generation}`;

    return screenshotSection(await client.publishScreenshots(request.target, folder, request.screenshots));
  } catch (error) {
    const reason = error instanceof ProviderError ? error.message : "an unexpected error";

    return `_Screenshots could not be added: ${redact(reason, request.token)}. They are on the job in the factory._`;
  }
}

/**
 * Commits any loose work, pushes the job branch and opens a pull request. It returns what happened instead of
 * throwing, so a failed delivery never loses the work: the branch stays on the worker for a person to push.
 */
export async function deliverWork(request: DeliveryRequest): Promise<DeliveryReport> {
  const git = request.git ?? runGit;
  const list = request.listCommits ?? listWorkspaceCommits;
  const { workspace, job, existing } = request;
  // Conflict fixes are pushed to the branch of a pull request that is already open, not to the workspace's own branch.
  const branch = existing?.branch ?? workspace.branch;
  const base = { branch, headSha: null, pullRequestUrl: null, pullRequestNumber: null };
  const identity: Record<string, string> = request.identity
    ? {
        GIT_AUTHOR_NAME: request.identity.name,
        GIT_COMMITTER_NAME: request.identity.name,
        GIT_AUTHOR_EMAIL: request.identity.email,
        GIT_COMMITTER_EMAIL: request.identity.email,
      }
    : {};

  try {
    if ((await git(workspace.path, ["status", "--porcelain"])).trim()) {
      await git(workspace.path, ["add", "-A"]);
      await git(workspace.path, ["commit", "-q", "-m", pullRequestTitle(job)], { env: identity });
    }

    if ((await list(workspace)).length === 0) {
      if (existing?.rework) {
        return {
          ...base,
          headSha: workspace.commit,
          status: "pull_request_open",
          pullRequestUrl: existing.pullRequestUrl,
          pullRequestNumber: existing.pullRequestNumber,
          detail: "The agent made no further changes; the pull request is as it was.",
        };
      }

      return { ...base, status: "no_changes", detail: "The agent made no changes, so nothing was pushed." };
    }

    // Only the repository's own files matter here; our own command-line settings are not listed by these scopes.
    const local = await git(workspace.path, ["config", "--local", "--list", "-z"]);
    // Git reads a worktree's own settings only when this extension is on, and refuses the command in a linked
    // worktree otherwise.
    const worktree = usesWorktreeConfig(local)
      ? await git(workspace.path, ["config", "--worktree", "--list", "-z"])
      : "";
    const unsafe = unsafeConfigKeys([local, worktree].join("\0"));

    if (unsafe.length) {
      return {
        ...base,
        status: "failed",
        detail:
          `Not pushed: the repository config sets ${unsafe.slice(0, 5).join(", ")}. ` +
          "Review the branch on the worker and push it yourself.",
      };
    }

    // Where the push happens. With an outbox the commits are first copied out of the agent's checkout, so what is
    // inspected here is exactly what is pushed, and the agent can change neither.
    const outbox = request.outbox;
    const repository = outbox?.repository ?? workspace.path;
    const tip = outbox ? `refs/factory/${job.id}-${request.generation}` : "HEAD";

    if (outbox) {
      await git(workspace.path, ["bundle", "create", outbox.bundlePath, "HEAD", `^${workspace.commit}`]);
      await git(outbox.repository, ["fetch", "--quiet", "--no-tags", outbox.bundlePath, `+HEAD:${tip}`]);
    }

    const leaked = await leakedSecrets(git, request, repository, tip);

    if (leaked.length) {
      return {
        ...base,
        status: "failed",
        detail:
          `${secretRefusal} ${leaked.join(", ")}. Send the job back: the agent starts over, so the value does not ` +
          "go with it. Change that secret if it may have been seen.",
      };
    }

    const headSha = (await git(repository, ["rev-parse", tip])).trim();

    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)) {
      throw new Error("Could not read the head commit");
    }

    const delays = request.pushRetryDelaysMs ?? [2_000, 10_000];

    for (let attempt = 0; ; attempt++) {
      try {
        await git(repository, ["push", "--no-verify", remoteUrl(request.target), `${tip}:refs/heads/${branch}`], {
          timeoutMs: 120_000,
          env: { GIT_ASKPASS: request.askpass, FACTORY_PUSH_TOKEN: request.token },
        });
        break;
      } catch (error) {
        if (attempt < delays.length) {
          await sleep(delays[attempt]);
          continue;
        }

        const reason = gitReason(error, request.token);
        const host = request.target.provider === "github" ? "GitHub" : "Bitbucket";

        return {
          ...base,
          headSha,
          status: "failed",
          detail: /Invalid username or token|Authentication failed/.test(reason)
            ? `${host} refused the saved sign-in. ${
                host === "GitHub" ? "Sign out, sign in again" : "Replace the publish token in Settings"
              }, then try delivery again. The work is kept.`
            : `Pushing the branch failed${reason ? ` (${reason})` : ""}. The work is kept; try delivery again.`,
        };
      }
    }

    if (existing && !existing.rework) {
      // Never merged automatically: a person should look at how the conflicts were resolved.
      return {
        ...base,
        headSha,
        status: "pull_request_open",
        pullRequestUrl: existing.pullRequestUrl,
        pullRequestNumber: existing.pullRequestNumber,
        detail: "Conflicts resolved and pushed to the pull request. It is waiting for review.",
      };
    }

    // Bitbucket is never merged, and its open request follows the branch by itself.
    if (existing && request.target.provider !== "github") {
      return {
        ...base,
        headSha,
        status: "pull_request_open",
        pullRequestUrl: existing.pullRequestUrl,
        pullRequestNumber: existing.pullRequestNumber,
        detail: "Changes pushed to the pull request. It is waiting for review.",
      };
    }

    const client = new PullRequestClient(request.token, request.fetcher);
    const title = pullRequestTitle(job);
    // For work carried on, this returns the request already open, or opens one if it was merged or closed meanwhile.
    const pull = await client.open(request.target, {
      branch,
      base: request.target.defaultBranch,
      title,
      description: [pullRequestBody(job, request.generation), await screenshotsFor(client, request)]
        .filter(Boolean)
        .join("\n\n"),
    });

    if (request.mode === "auto_merge") {
      const opened = { ...base, headSha, pullRequestUrl: pull.url, pullRequestNumber: pull.number };

      // GitHub can list the old head for a moment after a push; the server checks the head again before merging.
      if (request.target.provider !== "github" || (!existing && pull.headSha !== headSha)) {
        return {
          ...opened,
          status: "not_merged",
          detail: "Pull request opened. It was not merged automatically; merge it yourself.",
        };
      }

      // The server merges it once its checks pass, so the job does not hold a place while they run.
      return {
        ...opened,
        status: "pull_request_open",
        mergeWhenGreen: true,
        detail: "Pull request opened. It merges by itself once its checks pass.",
      };
    }

    return {
      ...base,
      headSha,
      status: "pull_request_open",
      pullRequestUrl: pull.url,
      pullRequestNumber: pull.number,
      detail: request.mode === "open_pr" ? "Pull request opened. It is waiting for review." : "Pull request opened.",
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    const detail =
      error instanceof ProviderError
        ? `The branch was pushed but the pull request failed: ${reason}.`
        : `Delivery failed: ${reason}`;

    return { ...base, status: "failed", detail: redact(detail, request.token) };
  }
}
