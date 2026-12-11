// Turns what a person pastes (a GitHub or Bitbucket URL, an SSH remote, or owner/name) into a repository reference.

export type ParsedRepositorySource = {
  provider: "github" | "bitbucket";
  owner: string;
  name: string;
};

const owner = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const name = /^[A-Za-z0-9._-]{1,100}$/;
const hosts: Record<string, ParsedRepositorySource["provider"]> = {
  "github.com": "github",
  "www.github.com": "github",
  "bitbucket.org": "bitbucket",
  "www.bitbucket.org": "bitbucket",
};

function reference(provider: ParsedRepositorySource["provider"], first: string, second: string) {
  const repository = second.replace(/\.git$/, "");

  if (!owner.test(first) || !name.test(repository) || repository === "." || repository === "..") {
    return null;
  }

  return { provider, owner: first, name: repository };
}

/** Returns null when the text is not a repository this factory can use. `owner/name` means GitHub. */
export function parseRepositorySource(text: string): ParsedRepositorySource | null {
  const value = text.trim();
  const ssh = /^git@([^:]+):([^/]+)\/([^/]+?)\/?$/.exec(value);

  if (ssh) {
    const provider = hosts[ssh[1].toLowerCase()];
    return provider ? reference(provider, ssh[2], ssh[3]) : null;
  }

  const short = /^([^/\s:]+)\/([^/\s:]+)$/.exec(value);

  if (short) {
    return reference("github", short[1], short[2]);
  }

  let url: URL;

  try {
    url = new URL(/^[a-z]+:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }

  const provider = hosts[url.hostname.toLowerCase()];
  const parts = url.pathname.split("/").filter(Boolean);

  if (!provider || parts.length < 2 || (url.protocol !== "https:" && url.protocol !== "http:")) {
    return null;
  }

  return reference(provider, parts[0], parts[1]);
}
