import { z } from "zod";
import {
  accessToken,
  boundedGet,
  filePath,
  MAX_RESPONSE_BYTES,
  parseInput,
  parseJson,
  parseTextFile,
  refName,
  repositorySegment,
  ScmReadError,
  type RepositoryReadOptions,
  type ScmBranch,
  type ScmBranchPage,
  type ScmIssuePage,
  type ScmRepository,
  type ScmTextFile,
} from "./common.ts";

const API_ROOT = "https://api.github.com/";
const MAX_BRANCHES = 100;
// Issue bodies can be long, so a smaller page keeps the response under the size limit.
const MAX_ISSUES = 50;

const repositoryInput = z.object({
  owner: repositorySegment,
  repository: repositorySegment,
}).strict();

const fileInput = repositoryInput.extend({
  path: filePath,
  ref: refName,
}).strict();

const repositoryResponse = z.object({
  name: z.string().min(1).max(100),
  owner: z.object({ login: z.string().min(1).max(100) }),
  default_branch: z.string().min(1).max(255),
  private: z.boolean(),
});

const branchesResponse = z.array(z.object({
  name: z.string().min(1).max(255),
  commit: z.object({
    sha: z.string().regex(/^[a-f0-9]{40,64}$/i),
  }),
})).max(MAX_BRANCHES);

const issuesResponse = z.array(z.object({
  number: z.number().int().positive().safe(),
  title: z.string().min(1).max(1000),
  body: z.string().max(200_000).nullable(),
  html_url: z.string().url().max(2048),
  // Present when the item is a pull request, which the issues endpoint also returns.
  pull_request: z.unknown().optional(),
})).max(MAX_ISSUES);

const fileResponse = z.object({
  type: z.literal("file"),
  encoding: z.literal("base64"),
  content: z.string().max(Math.ceil(MAX_RESPONSE_BYTES / 3) * 4 + 4096),
  size: z.number().int().min(0).max(MAX_RESPONSE_BYTES),
});

export class GitHubRepositoryReader {
  private readonly token: string;
  private readonly fetcher: typeof fetch;

  constructor(options: RepositoryReadOptions) {
    const parsedToken = accessToken.safeParse(options.token);
    if (!parsedToken.success) {
      throw new ScmReadError(
        "github",
        "getRepository",
        "invalid_input",
        "Invalid GitHub access token",
      );
    }

    this.token = parsedToken.data;
    this.fetcher = options.fetcher ?? fetch;
  }

  async getRepository(owner: string, repository: string): Promise<ScmRepository> {
    const input = parseInput("github", "getRepository", repositoryInput, { owner, repository });
    const { body } = await boundedGet({
      provider: "github",
      operation: "getRepository",
      apiRoot: API_ROOT,
      endpoint: `repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repository)}`,
      token: this.token,
      fetcher: this.fetcher,
      accept: "application/vnd.github+json",
    });
    const result = parseJson("github", "getRepository", body, repositoryResponse);

    if (
      result.owner.login.toLowerCase() !== input.owner.toLowerCase()
      || result.name.toLowerCase() !== input.repository.toLowerCase()
    ) {
      throw new ScmReadError(
        "github",
        "getRepository",
        "invalid_response",
        "GitHub returned a different repository than requested",
      );
    }

    return {
      owner: result.owner.login,
      name: result.name,
      defaultBranch: result.default_branch,
      isPrivate: result.private,
    };
  }

  async listBranches(owner: string, repository: string): Promise<ScmBranchPage> {
    const input = parseInput("github", "listBranches", repositoryInput, { owner, repository });
    const { body, headers } = await boundedGet({
      provider: "github",
      operation: "listBranches",
      apiRoot: API_ROOT,
      endpoint: `repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repository)}`
        + `/branches?per_page=${MAX_BRANCHES}`,
      token: this.token,
      fetcher: this.fetcher,
      accept: "application/vnd.github+json",
    });
    const result = parseJson("github", "listBranches", body, branchesResponse);
    const branches: ScmBranch[] = result.map((branch) => ({
      name: branch.name,
      target: branch.commit.sha,
    }));

    return {
      branches,
      truncated: /<[^>]+>;\s*rel="next"/.test(headers.get("link") ?? ""),
    };
  }

  /** Open issues, newest first. Pull requests are left out. Reads only; nothing is written to GitHub. */
  async listOpenIssues(owner: string, repository: string): Promise<ScmIssuePage> {
    const input = parseInput("github", "listIssues", repositoryInput, { owner, repository });
    const { body, headers } = await boundedGet({
      provider: "github",
      operation: "listIssues",
      apiRoot: API_ROOT,
      endpoint: `repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repository)}`
        + `/issues?state=open&sort=created&direction=desc&per_page=${MAX_ISSUES}`,
      token: this.token,
      fetcher: this.fetcher,
      accept: "application/vnd.github+json",
    });
    const result = parseJson("github", "listIssues", body, issuesResponse);
    const prefix = `https://github.com/${input.owner}/${input.repository}/issues/`.toLowerCase();
    const issues = result
      .filter((item) => item.pull_request === undefined)
      .map((item) => {
        // The link is shown to people and stored with the job, so it must point at this issue.
        if (item.html_url.toLowerCase() !== `${prefix}${item.number}`) {
          throw new ScmReadError(
            "github",
            "listIssues",
            "invalid_response",
            "GitHub returned an issue link for a different repository",
          );
        }

        return { number: item.number, title: item.title, body: item.body ?? "", url: item.html_url };
      });

    return {
      issues,
      truncated: /<[^>]+>;\s*rel="next"/.test(headers.get("link") ?? ""),
    };
  }

  async readFile(
    owner: string,
    repository: string,
    path: string,
    ref: string,
  ): Promise<ScmTextFile> {
    const input = parseInput("github", "readFile", fileInput, { owner, repository, path, ref });
    const filePathSegments = input.path.split("/").map(encodeURIComponent).join("/");
    const endpoint = `repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repository)}`
      + `/contents/${filePathSegments}?ref=${encodeURIComponent(input.ref)}`;
    const { body } = await boundedGet({
      provider: "github",
      operation: "readFile",
      apiRoot: API_ROOT,
      endpoint,
      token: this.token,
      fetcher: this.fetcher,
      accept: "application/vnd.github+json",
    });
    const result = parseJson("github", "readFile", body, fileResponse);
    const base64 = result.content.replace(/[ \t\r\n]/g, "");

    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
      throw new ScmReadError(
        "github",
        "readFile",
        "invalid_response",
        "GitHub returned invalid base64 file content",
      );
    }

    const bytes = Buffer.from(base64, "base64");
    if (bytes.toString("base64") !== base64 || bytes.byteLength !== result.size) {
      throw new ScmReadError(
        "github",
        "readFile",
        "invalid_response",
        "GitHub returned inconsistent file content",
      );
    }

    return parseTextFile("github", "readFile", input.path, input.ref, bytes);
  }
}
