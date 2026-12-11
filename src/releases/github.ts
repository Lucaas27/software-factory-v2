import { z } from "zod";

// GitHub calls for releases and waiting jobs: where a pull request stands, and creating a release (GitHub makes the tag
// on the default branch's head). The token is the publish token, never logged or returned.

const API_ROOT = "https://api.github.com/";
const segment = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);

export type PullState = "open" | "conflicting" | "checking" | "merged" | "closed";

export class ReleasePublishError extends Error {}

export function githubReleases(options: { token: string; fetcher?: typeof fetch }) {
  const fetcher = options.fetcher ?? fetch;

  async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
    try {
      return await fetcher(new URL(path, API_ROOT), {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${options.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ReleasePublishError("GitHub could not be reached. Try again.");
    }
  }

  function base(owner: string, name: string): string {
    return `repos/${segment.parse(owner)}/${segment.parse(name)}`;
  }

  return {
    /** "open" also covers a pull request that cannot be found, which can just mean the token lost access. */
    async pullState(owner: string, name: string, number: number): Promise<PullState> {
      const response = await call("GET", `${base(owner, name)}/pulls/${z.number().int().positive().parse(number)}`);

      if (response.status === 404) {
        return "open";
      }

      if (!response.ok) {
        throw new ReleasePublishError(`GitHub answered ${response.status} when checking pull request #${number}.`);
      }

      const body = z
        .object({ merged: z.boolean(), state: z.string(), mergeable: z.boolean().nullish() })
        .safeParse(await response.json().catch(() => null));

      if (!body.success) {
        return "open";
      }

      if (body.data.merged || body.data.state === "closed") {
        return body.data.merged ? "merged" : "closed";
      }

      // GitHub answers null while it is still working out whether the branch merges cleanly.
      return body.data.mergeable === false ? "conflicting" : body.data.mergeable === null ? "checking" : "open";
    },

    async merged(owner: string, name: string, number: number): Promise<boolean> {
      const response = await call("GET", `${base(owner, name)}/pulls/${z.number().int().positive().parse(number)}`);

      if (response.status === 404) {
        return false;
      }

      if (!response.ok) {
        throw new ReleasePublishError(`GitHub answered ${response.status} when checking pull request #${number}.`);
      }

      const body = z.object({ merged: z.boolean() }).safeParse(await response.json().catch(() => null));
      return body.success && body.data.merged;
    },

    async create(
      owner: string,
      name: string,
      input: { tag: string; target: string; title: string; notes: string },
    ): Promise<string | null> {
      const response = await call("POST", `${base(owner, name)}/releases`, {
        tag_name: input.tag,
        target_commitish: input.target,
        name: input.title,
        body: input.notes,
      });

      if (response.status === 422) {
        throw new ReleasePublishError(`GitHub refused the release: the tag ${input.tag} probably exists already.`);
      }

      if (response.status === 401 || response.status === 403 || response.status === 404) {
        throw new ReleasePublishError("GitHub did not allow a release in this repository.");
      }

      if (!response.ok) {
        throw new ReleasePublishError(`GitHub answered ${response.status} when creating the release.`);
      }

      const body = z.object({ html_url: z.string().url() }).safeParse(await response.json().catch(() => null));
      return body.success ? body.data.html_url : null;
    },
  };
}
