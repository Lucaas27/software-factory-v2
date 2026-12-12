import { ProviderError } from "./provider-error.ts";

// Screenshots of a change, kept on a branch of their own so the pull request can show them. The branch is one commit
// with no history, rewritten each time without the old files, so the repository does not grow.

export const screenshotBranch = "factory-screenshots";
const keptDays = 7;
const day = 24 * 60 * 60 * 1_000;

export type Screenshot = { name: string; bytes: Uint8Array };
export type PublishedScreenshot = { name: string; url: string };

type Call = (method: "GET" | "POST" | "PATCH", path: string, body?: unknown) => Promise<{ json: unknown }>;
type Entry = { path: string; mode: string; type: string; sha: string };

function sha(json: unknown): string {
  const value = (json as { sha?: unknown } | null)?.sha;

  if (typeof value !== "string") {
    throw new ProviderError("The provider did not accept the screenshots");
  }
  return value;
}

/** The files on the branch now, or null when there is no such branch. */
async function current(call: Call, git: string): Promise<Entry[] | null> {
  let commit: string;

  try {
    const ref = (await call("GET", `${git}/ref/heads/${screenshotBranch}`)).json as { object: { sha: string } };
    commit = ref.object.sha;
  } catch (error) {
    if (error instanceof ProviderError && error.status === 404) {
      return null;
    }
    throw error;
  }

  const { tree } = (await call("GET", `${git}/commits/${commit}`)).json as { tree: { sha: string } };
  const listing = (await call("GET", `${git}/trees/${tree.sha}?recursive=1`)).json as {
    tree: Entry[];
    truncated: boolean;
  };
  const files = listing.tree.filter((entry) => entry.type === "blob");

  // Rewriting a branch drops whatever is not carried over, so one that holds anything of anyone else's is left alone.
  if (listing.truncated || files.some((entry) => !/^shots\/\d{4}-\d{2}-\d{2}\//.test(entry.path))) {
    throw new ProviderError(`The branch ${screenshotBranch} holds other files, so it was left alone`);
  }
  return files;
}

// The branch is rewritten from what it held, so two jobs writing at once would lose one job's images. A worker's
// jobs share a process: they take turns here.
let turn: Promise<unknown> = Promise.resolve();

export function publishScreenshotBranch(
  ...request: Parameters<typeof writeScreenshotBranch>
): Promise<PublishedScreenshot[]> {
  const result = turn.then(() => writeScreenshotBranch(...request));
  turn = result.catch(() => undefined);
  return result;
}

async function writeScreenshotBranch(
  call: Call,
  target: { owner: string; name: string },
  folder: string,
  files: readonly Screenshot[],
  now = Date.now(),
): Promise<PublishedScreenshot[]> {
  const repository = `${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}`;
  const git = `/repos/${repository}/git`;
  const existing = await current(call, git);
  const oldest = new Date(now - keptDays * day).toISOString().slice(0, 10);
  const kept = (existing ?? []).filter((entry) => entry.path.slice("shots/".length, "shots/".length + 10) >= oldest);
  const added: (Entry & { name: string })[] = [];

  for (const file of files) {
    const blob = await call("POST", `${git}/blobs`, {
      content: Buffer.from(file.bytes).toString("base64"),
      encoding: "base64",
    });
    const path = `shots/${new Date(now).toISOString().slice(0, 10)}/${folder}/${file.name}`;
    added.push({ name: file.name, path, mode: "100644", type: "blob", sha: sha(blob.json) });
  }

  const paths = new Set(added.map((entry) => entry.path));
  const entries = [...kept.filter((entry) => !paths.has(entry.path)), ...added].map(({ path, mode, type, sha }) => ({
    path,
    mode,
    type,
    sha,
  }));
  const tree = sha((await call("POST", `${git}/trees`, { tree: entries })).json);
  const commit = sha(
    (await call("POST", `${git}/commits`, { message: "chore: screenshots [skip ci]", tree, parents: [] })).json,
  );

  if (existing) {
    await call("PATCH", `${git}/refs/heads/${screenshotBranch}`, { sha: commit, force: true });
  } else {
    await call("POST", `${git}/refs`, { ref: `refs/heads/${screenshotBranch}`, sha: commit });
  }

  return added.map((entry) => ({
    name: entry.name,
    url: `https://github.com/${repository}/blob/${screenshotBranch}/${entry.path
      .split("/")
      .map(encodeURIComponent)
      .join("/")}?raw=true`,
  }));
}

/** The part of a pull request description that shows the screenshots, "before" ones first. */
export function screenshotSection(shots: readonly PublishedScreenshot[]): string {
  const order = (name: string) => (name.startsWith("before") ? 0 : 1);
  const sorted = [...shots].sort((a, b) => order(a.name) - order(b.name) || a.name.localeCompare(b.name));

  return [
    "## Screenshots",
    ...sorted.map((shot) => `**${shot.name}**\n\n<img src="${shot.url}" width="300" alt="${shot.name}">`),
    `_Kept for ${keptDays} days._`,
  ].join("\n\n");
}
