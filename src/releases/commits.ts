import { z } from "zod";
import { ReleasePublishError } from "./github.ts";

// GitHub reads for the release watch: the commits on an app repository's default branch and the comments on one. The
// token is the publish token, never logged or returned.

const API_ROOT = "https://api.github.com/";
const segment = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const sha = z.string().regex(/^[0-9a-f]{7,64}$/);
const branchName = z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/);
const titleMax = 300;
const apiCommit = z.object({
  sha,
  commit: z.object({
    message: z.string(),
    committer: z.object({ date: z.string() }).nullish(),
    author: z.object({ date: z.string() }).nullish(),
  }),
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

export function githubCommits(options: { token: string; fetcher?: typeof fetch }) {
  const fetcher = options.fetcher ?? fetch;

  async function get(path: string): Promise<Response> {
    try {
      return await fetcher(new URL(path, API_ROOT), {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${options.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
    } catch {
      throw new ReleasePublishError("GitHub could not be reached. Try again.");
    }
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

        // One commit per page, so the last page is the root commit; no last page means the head is the root.
        const last = /[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(head.headers.get("link") ?? "")?.[1];

        if (!last) {
          return [];
        }

        const page = await get(`${list}&page=${Number(last)}`);
        const root = page.ok ? z.array(apiCommit).safeParse(await page.json().catch(() => null)) : undefined;

        if (!root?.success || !root.data[0]) {
          throw new ReleasePublishError(`GitHub answered ${page.status} when listing commits.`);
        }

        from = root.data[0].sha;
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

    /** The comments on a commit, oldest first, with who wrote each. A deleted account reads as an empty name. */
    async comments(owner: string, name: string, commit: string) {
      const response = await get(`${base(owner, name)}/commits/${sha.parse(commit)}/comments?per_page=100`);

      if (!response.ok) {
        throw new ReleasePublishError(`GitHub answered ${response.status} when reading comments.`);
      }

      const body = apiComments.safeParse(await response.json().catch(() => null));

      if (!body.success) {
        throw new ReleasePublishError("GitHub's comments could not be read.");
      }

      return body.data.map((comment) => ({
        id: comment.id,
        author: comment.user?.login ?? "",
        // A person can register a name that looks like the bot's; only the account type tells them apart.
        bot: comment.user?.type === "Bot",
        body: comment.body ?? "",
      }));
    },
  };
}
