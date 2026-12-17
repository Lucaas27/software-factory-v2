import { z } from "zod";

// Committing an approved design is done by the factory itself, on the owner's approval. Agents never get this.

export class CommitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommitError";
  }
}

export type CommitInput = {
  owner: string;
  name: string;
  branch: string;
  base?: string;
  files: { path: string; bytes: Uint8Array }[];
  message: string;
};

const withSha = z.object({ sha: z.string() });
const reference = z.object({ object: withSha });
const commit = z.object({ tree: withSha });

/**
 * Commits files to a branch in one commit. With `base`, the branch is created from `base`;
 * without it, the branch moves forward and must not have moved since it was read.
 */
export async function commitFiles(
  input: CommitInput,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<{ sha: string }> {
  if (input.files.length === 0) throw new CommitError("There are no files to commit.");
  for (const file of input.files) {
    if (!safePath(file.path)) throw new CommitError(`"${file.path}" is not a path inside the repository.`);
  }

  const repository = `https://api.github.com/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.name)}`;
  const call = async (method: string, path: string, body?: unknown) => {
    let response: Response;
    try {
      response = await fetcher(`${repository}/${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "software-factory",
          "x-github-api-version": "2022-11-28",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new CommitError("GitHub could not be reached. Nothing was committed that we know of; try again.");
    }
    return response;
  };
  // Response bodies are never put in messages: they can echo what was sent.
  const refused = (response: Response, what: string) =>
    new CommitError(
      response.status === 401 || response.status === 403
        ? "GitHub did not allow this. Sign out, sign in with GitHub again, then approve."
        : `GitHub could not ${what} (${response.status}). Try again.`,
    );

  const from = input.base ?? input.branch;
  const read = await call("GET", `git/ref/${branchPath(from)}`);
  if (read.status === 404) throw new CommitError(`GitHub has no branch "${from}" in ${input.owner}/${input.name}.`);
  if (!read.ok) throw refused(read, "read the branch");
  const parent = reference.parse(await read.json()).object.sha;

  const parentCommit = await call("GET", `git/commits/${encodeURIComponent(parent)}`);
  if (!parentCommit.ok) throw refused(parentCommit, "read the latest commit");
  const baseTree = commit.parse(await parentCommit.json()).tree.sha;

  const tree: { path: string; mode: "100644"; type: "blob"; sha: string }[] = [];
  for (const file of input.files) {
    const blob = await call("POST", "git/blobs", {
      content: Buffer.from(file.bytes).toString("base64"),
      encoding: "base64",
    });
    if (!blob.ok) throw refused(blob, "save a file");
    tree.push({ path: file.path, mode: "100644", type: "blob", sha: withSha.parse(await blob.json()).sha });
  }

  const newTree = await call("POST", "git/trees", { base_tree: baseTree, tree });
  if (!newTree.ok) throw refused(newTree, "save the files");
  const treeSha = withSha.parse(await newTree.json()).sha;

  const newCommit = await call("POST", "git/commits", { message: input.message, tree: treeSha, parents: [parent] });
  if (!newCommit.ok) throw refused(newCommit, "make the commit");
  const sha = withSha.parse(await newCommit.json()).sha;

  const moved =
    input.base === undefined
      ? await call("PATCH", `git/refs/${branchPath(input.branch)}`, { sha, force: false })
      : await call("POST", "git/refs", { ref: `refs/heads/${input.branch}`, sha });
  if (moved.status === 409 || moved.status === 422) {
    throw new CommitError(
      input.base === undefined
        ? `The branch "${input.branch}" changed while the files were being committed. Try again.`
        : `The branch "${input.branch}" already exists. Try again with another branch.`,
    );
  }
  if (!moved.ok) throw refused(moved, "update the branch");

  return { sha };
}

/** `heads/<branch>` with each segment encoded, the form GitHub expects for refs with slashes. */
function branchPath(branch: string): string {
  return `heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
}

function safePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\")) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
