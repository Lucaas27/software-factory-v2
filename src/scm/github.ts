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
  type ScmRepository,
  type ScmTextFile,
} from "./common.ts";

const API_ROOT = "https://api.github.com/";
const MAX_BRANCHES = 100;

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
