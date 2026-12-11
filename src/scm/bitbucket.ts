import { z } from "zod";
import {
  accessToken,
  boundedGet,
  filePath,
  parseInput,
  parseJson,
  parseTextFile,
  type RepositoryReadOptions,
  refName,
  repositorySegment,
  type ScmBranch,
  type ScmBranchPage,
  ScmReadError,
  type ScmRepository,
  type ScmTextFile,
} from "./common.ts";

const API_ROOT = "https://api.bitbucket.org/";
const MAX_BRANCHES = 100;

const repositoryInput = z
  .object({
    workspace: repositorySegment,
    repository: repositorySegment,
  })
  .strict();

const fileInput = repositoryInput
  .extend({
    path: filePath,
    ref: refName,
  })
  .strict();

const repositoryResponse = z.object({
  slug: repositorySegment,
  workspace: z.object({ slug: repositorySegment }),
  mainbranch: z
    .object({ name: z.string().min(1).max(255) })
    .nullable()
    .optional(),
  is_private: z.boolean(),
});

const branchesResponse = z.object({
  values: z
    .array(
      z.object({
        name: z.string().min(1).max(255),
        target: z.object({
          hash: z.string().regex(/^[a-f0-9]{40,64}$/i),
        }),
      }),
    )
    .max(MAX_BRANCHES),
  next: z.string().max(2048).nullable().optional(),
});

export class BitbucketCloudRepositoryReader {
  private readonly token: string;
  private readonly fetcher: typeof fetch;

  constructor(options: RepositoryReadOptions) {
    const parsedToken = accessToken.safeParse(options.token);
    if (!parsedToken.success) {
      throw new ScmReadError("bitbucket", "getRepository", "invalid_input", "Invalid Bitbucket access token");
    }

    this.token = parsedToken.data;
    this.fetcher = options.fetcher ?? fetch;
  }

  async getRepository(workspace: string, repository: string): Promise<ScmRepository> {
    const input = parseInput("bitbucket", "getRepository", repositoryInput, {
      workspace,
      repository,
    });
    const { body } = await boundedGet({
      provider: "bitbucket",
      operation: "getRepository",
      apiRoot: API_ROOT,
      endpoint: `2.0/repositories/${encodeURIComponent(input.workspace)}` + `/${encodeURIComponent(input.repository)}`,
      token: this.token,
      fetcher: this.fetcher,
      accept: "application/json",
    });
    const result = parseJson("bitbucket", "getRepository", body, repositoryResponse);

    if (
      result.workspace.slug.toLowerCase() !== input.workspace.toLowerCase() ||
      result.slug.toLowerCase() !== input.repository.toLowerCase()
    ) {
      throw new ScmReadError(
        "bitbucket",
        "getRepository",
        "invalid_response",
        "Bitbucket returned a different repository than requested",
      );
    }

    return {
      owner: result.workspace.slug,
      name: result.slug,
      defaultBranch: result.mainbranch?.name ?? null,
      isPrivate: result.is_private,
    };
  }

  async listBranches(workspace: string, repository: string): Promise<ScmBranchPage> {
    const input = parseInput("bitbucket", "listBranches", repositoryInput, {
      workspace,
      repository,
    });
    const { body } = await boundedGet({
      provider: "bitbucket",
      operation: "listBranches",
      apiRoot: API_ROOT,
      endpoint:
        `2.0/repositories/${encodeURIComponent(input.workspace)}` +
        `/${encodeURIComponent(input.repository)}/refs/branches?pagelen=${MAX_BRANCHES}`,
      token: this.token,
      fetcher: this.fetcher,
      accept: "application/json",
    });
    const result = parseJson("bitbucket", "listBranches", body, branchesResponse);
    const branches: ScmBranch[] = result.values.map((branch) => ({
      name: branch.name,
      target: branch.target.hash,
    }));

    return {
      branches,
      truncated: result.next !== undefined && result.next !== null,
    };
  }

  async readFile(workspace: string, repository: string, path: string, ref: string): Promise<ScmTextFile> {
    const input = parseInput("bitbucket", "readFile", fileInput, {
      workspace,
      repository,
      path,
      ref,
    });
    const filePathSegments = input.path.split("/").map(encodeURIComponent).join("/");
    const endpoint =
      `2.0/repositories/${encodeURIComponent(input.workspace)}` +
      `/${encodeURIComponent(input.repository)}/src/${encodeURIComponent(input.ref)}` +
      `/${filePathSegments}`;
    const { body } = await boundedGet({
      provider: "bitbucket",
      operation: "readFile",
      apiRoot: API_ROOT,
      endpoint,
      token: this.token,
      fetcher: this.fetcher,
      accept: "text/plain",
    });

    return parseTextFile("bitbucket", "readFile", input.path, input.ref, body);
  }
}
