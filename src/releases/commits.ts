import { z } from "zod";
import { ReleasePublishError } from "./github.ts";

// GitHub reads for the release watch: the commits on an app repository's default branch and the comments on one. The
// token is the publish token, never logged or returned.

const API_ROOT = "https://api.github.com/";
const segment = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const sha = z.string().regex(/^[0-9a-f]{7,64}$/);
const branchName = z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/);
const filePath = z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/);
const titleMax = 300;
const comparePages = 10;
// GitHub lists at most this many files of a comparison.
const githubFileCap = 300;
const apiCommit = z.object({
  sha,
  commit: z.object({
    message: z.string(),
    committer: z.object({ date: z.string() }).nullish(),
    author: z.object({ date: z.string() }).nullish(),
  }),
});
const apiCompare = z.object({
  commits: z.array(apiCommit),
  total_commits: z.number().int().optional(),
  files: z.array(z.object({ filename: z.string(), status: z.string() })).optional(),
});
const apiComments = z.array(
  z.object({
    id: z.number().int(),
    body: z.string().nullish(),
    user: z.object({ login: z.string(), type: z.string().optional() }).nullish(),
  }),
);

function toCommit(value: z.infer<typeof apiCommit>) {
  const date = Date.parse(value.commit.committer?.date ?? value.commit.author?.date ?? "");

  return {
    sha: value.sha,
    title: (value.commit.message.split("\n")[0] ?? "").trim().slice(0, titleMax),
    // An unreadable date counts as now, so the commit is not announced as unmarked before its time.
    committedAt: Number.isNaN(date) ? Date.now() : date,
  };
}

const commentPages = 10;
const apiRuns = z.object({ workflow_runs: z.array(z.object({ id: z.number().int() })) });
const apiJobs = z.object({
  jobs: z.array(
    z.object({
      id: z.number().int(),
      conclusion: z.string().nullish(),
      html_url: z.string().nullish(),
      steps: z.array(z.object({ name: z.string(), conclusion: z.string().nullish() })).optional(),
    }),
  ),
});
const failureLines = 8;
const failureLineMax = 300;

/** Why a staging run failed: the step, the last lines it printed, and the job's page. */
export type StagingFailure = { step: string; url?: string; lines: string[] };

/** The last lines before the log's last error, without GitHub's time stamps, colours and npm's own closing lines. */
function lastWords(log: string): string[] {
  const lines = log.split(/\r?\n/).map((line) =>
    line
      .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "")
      .replace(/\u001b\[[\d;]*[A-Za-z]/g, "")
      .trim(),
  );
  // Later steps print after the one that failed, so the end of the log is not the end of the story.
  const end = lines.findLastIndex((line) => line.startsWith("##[error]"));

  if (end < 0) {
    return [];
  }

  const error = (lines[end] ?? "").replace("##[error]", "");
  const said = lines.slice(0, end).filter((line) => line && !/^(##\[|npm error)/.test(line));

  // "Process completed with exit code 1" tells nothing; any other error line does.
  return [...said, ...(error.startsWith("Process completed") ? [] : [error])]
    .slice(-failureLines)
    .map((line) => (line.length > failureLineMax ? `${line.slice(0, failureLineMax - 1)}…` : line));
}

export function githubCommits(options: { token: string; fetcher?: typeof fetch }) {
  const fetcher = options.fetcher ?? fetch;

  async function get(path: string, accept = "application/vnd.github+json"): Promise<Response> {
    try {
      return await fetcher(new URL(path, API_ROOT), {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          Accept: accept,
          Authorization: `Bearer ${options.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
    } catch {
      throw new ReleasePublishError("GitHub could not be reached. Try again.");
    }
  }

  // One commit per page, so the last page is the root commit; no last page means the head is the root (null).
  async function rootFrom(list: string, head: Response): Promise<string | null> {
    const last = /[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(head.headers.get("link") ?? "")?.[1];

    if (!last) {
      return null;
    }

    const page = await get(`${list}&page=${Number(last)}`);
    const root = page.ok ? z.array(apiCommit).safeParse(await page.json().catch(() => null)) : undefined;

    if (!root?.success || !root.data[0]) {
      throw new ReleasePublishError(`GitHub answered ${page.status} when listing commits.`);
    }

    return root.data[0].sha;
  }

  // GitHub answers with a short-lived address on another host, which must not be given the token.
  async function jobLog(path: string): Promise<string> {
    const signal = AbortSignal.timeout(15_000);
    const answer = await fetcher(new URL(path, API_ROOT), {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { Authorization: `Bearer ${options.token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
    const address = new URL(answer.headers.get("location") ?? "");

    if (address.protocol !== "https:") {
      return "";
    }

    const log = await fetcher(address, { method: "GET", redirect: "error", signal });

    return log.ok ? await log.text() : "";
  }

  const base = (owner: string, name: string) => `repos/${segment.parse(owner)}/${segment.parse(name)}`;

  return {
    /**
     * Commits after `since` on the branch, oldest first (the first hundred). With no `since`, those after the
     * repository's root commit, which is how far back an app's own history goes. A base GitHub no longer knows (a
     * rewritten branch) gives only the newest commit.
     */
    async commitsSince(owner: string, name: string, branch: string, since: string | null) {
      const where = base(owner, name);
      const ref = branchName.parse(branch);
      const list = `${where}/commits?sha=${encodeURIComponent(ref)}&per_page=1`;
      let head: Response | undefined;
      let from = since;

      if (from === null) {
        head = await get(list);

        // An empty repository answers 409: nothing to read yet.
        if (head.status === 409) {
          return [];
        }

        if (!head.ok) {
          throw new ReleasePublishError(`GitHub answered ${head.status} when listing commits.`);
        }

        from = await rootFrom(list, head);

        if (!from) {
          return [];
        }
      }

      const response = await get(`${where}/compare/${sha.parse(from)}...${encodeURIComponent(ref)}?per_page=100`);

      if (response.ok) {
        const body = z.object({ commits: z.array(apiCommit) }).safeParse(await response.json().catch(() => null));

        if (!body.success) {
          throw new ReleasePublishError("GitHub's list of commits could not be read.");
        }

        return body.data.commits.map(toCommit);
      }

      if (response.status !== 404) {
        throw new ReleasePublishError(`GitHub answered ${response.status} when listing commits.`);
      }

      const newest = head ?? (await get(list));

      if (newest.status === 409) {
        return [];
      }

      if (!newest.ok) {
        throw new ReleasePublishError(`GitHub answered ${newest.status} when listing commits.`);
      }

      const body = z.array(apiCommit).safeParse(await newest.json().catch(() => null));

      if (!body.success) {
        throw new ReleasePublishError("GitHub's list of commits could not be read.");
      }

      return body.data.map(toCommit);
    },

    /** The newest commits of a branch, newest first (at most `limit`). An empty repository gives none. */
    async recent(owner: string, name: string, branch: string, limit: number): Promise<{ sha: string }[]> {
      const response = await get(
        `${base(owner, name)}/commits?sha=${encodeURIComponent(branchName.parse(branch))}&per_page=${Math.min(Math.max(limit, 1), 100)}`,
      );

      if (response.status === 409) {
        return [];
      }

      if (!response.ok) {
        throw new ReleasePublishError(`GitHub answered ${response.status} when listing commits.`);
      }

      const body = z.array(apiCommit).safeParse(await response.json().catch(() => null));

      if (!body.success) {
        throw new ReleasePublishError("GitHub's list of commits could not be read.");
      }

      return body.data.map((commit) => ({ sha: commit.sha }));
    },

    /** The repository's root commit, or null for an empty repository or one with a single commit. */
    async root(owner: string, name: string, branch: string): Promise<string | null> {
      const list = `${base(owner, name)}/commits?sha=${encodeURIComponent(branchName.parse(branch))}&per_page=1`;
      const head = await get(list);

      if (head.status === 409) {
        return null;
      }

      if (!head.ok) {
        throw new ReleasePublishError(`GitHub answered ${head.status} when listing commits.`);
      }

      return await rootFrom(list, head);
    },

    /**
     * What changed from `from` to `to`: the commits, oldest first (up to ten pages of a hundred), and the files with
     * how each changed. `more` says commits remain beyond those listed; `moreFiles` that GitHub's cap of 300 files
     * may have hidden some.
     */
    async compare(owner: string, name: string, from: string, to: string) {
      const where = `${base(owner, name)}/compare/${sha.parse(from)}...${sha.parse(to)}`;
      const commits: { sha: string; title: string }[] = [];
      const files = new Map<string, string>();
      let total = 0;

      for (let page = 1; page <= comparePages; page++) {
        const response = await get(`${where}?per_page=100&page=${page}`);

        if (!response.ok) {
          throw new ReleasePublishError(`GitHub answered ${response.status} when comparing commits.`);
        }

        const body = apiCompare.safeParse(await response.json().catch(() => null));

        if (!body.success) {
          throw new ReleasePublishError("GitHub's comparison could not be read.");
        }

        total = body.data.total_commits ?? body.data.commits.length;
        commits.push(...body.data.commits.map((commit) => ({ sha: commit.sha, title: toCommit(commit).title })));

        for (const file of body.data.files ?? []) {
          files.set(file.filename, file.status);
        }

        if (body.data.commits.length < 100 || commits.length >= total) {
          break;
        }
      }

      return {
        commits,
        files: [...files].map(([path, status]) => ({ path, status })),
        more: total > commits.length,
        moreFiles: files.size >= githubFileCap,
      };
    },

    /**
     * Why the newest staging run of a commit failed, or null when no failed run is found. GitHub has already hidden
     * the secrets in the log. A log that cannot be read leaves the step and the link.
     */
    async stagingFailure(owner: string, name: string, commit: string): Promise<StagingFailure | null> {
      const actions = `${base(owner, name)}/actions`;
      const read = async <T>(path: string, shape: z.ZodType<T>): Promise<T> => {
        const response = await get(path);
        const body = response.ok ? shape.safeParse(await response.json().catch(() => null)) : undefined;

        if (!body?.success) {
          throw new ReleasePublishError(`GitHub answered ${response.status} when reading a staging run.`);
        }

        return body.data;
      };
      const query = `head_sha=${sha.parse(commit)}&per_page=1`;
      const run = (await read(`${actions}/workflows/staging.yml/runs?${query}`, apiRuns)).workflow_runs[0];

      if (!run) {
        return null;
      }

      const { jobs } = await read(`${actions}/runs/${run.id}/jobs?per_page=100`, apiJobs);
      const job = jobs.find((one) => one.conclusion === "failure");
      const step = job?.steps?.find((one) => one.conclusion === "failure");

      if (!job || !step) {
        return null;
      }

      const log = await jobLog(`${actions}/jobs/${job.id}/logs`).catch(() => "");

      return { step: step.name, ...(job.html_url ? { url: job.html_url } : {}), lines: lastWords(log) };
    },

    /** The text of one file at a commit. */
    async file(owner: string, name: string, path: string, commit: string): Promise<string> {
      const response = await get(
        `${base(owner, name)}/contents/${filePath.parse(path).split("/").map(encodeURIComponent).join("/")}?ref=${sha.parse(commit)}`,
        "application/vnd.github.raw+json",
      );

      if (!response.ok) {
        throw new ReleasePublishError(`GitHub answered ${response.status} when reading a file.`);
      }

      return await response.text();
    },

    /**
     * The comments on a commit, oldest first, with who wrote each. A deleted account reads as an empty name. Every
     * page is read, up to ten, because a commit that is checked every hour collects markers for days.
     */
    async comments(owner: string, name: string, commit: string) {
      const found: z.infer<typeof apiComments> = [];

      for (let page = 1; page <= commentPages; page++) {
        const response = await get(
          `${base(owner, name)}/commits/${sha.parse(commit)}/comments?per_page=100&page=${page}`,
        );

        if (!response.ok) {
          throw new ReleasePublishError(`GitHub answered ${response.status} when reading comments.`);
        }

        const body = apiComments.safeParse(await response.json().catch(() => null));

        if (!body.success) {
          throw new ReleasePublishError("GitHub's comments could not be read.");
        }

        found.push(...body.data);

        // A page that is not full is the last one.
        if (body.data.length < 100) {
          break;
        }
      }

      return found.map((comment) => ({
        id: comment.id,
        author: comment.user?.login ?? "",
        // A person can register a name that looks like the bot's; only the account type tells them apart.
        bot: comment.user?.type === "Bot",
        body: comment.body ?? "",
      }));
    },
  };
}
