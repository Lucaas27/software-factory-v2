import { describe, expect, it } from "vitest";
import { GitHubRepositoryReader } from "../src/scm/index.ts";

type RequestCall = {
  url: URL;
  init: RequestInit | undefined;
};

function fakeFetch(response: Response) {
  const calls: RequestCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: new URL(input.toString()), init });
    return response;
  };

  return { fetcher, calls };
}

function jsonResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function githubFile(content: string) {
  const bytes = Buffer.from(content, "utf8");
  return {
    type: "file",
    encoding: "base64",
    content: bytes.toString("base64"),
    size: bytes.byteLength,
  };
}

describe("GitHub repository reader", () => {
  it("uses only the fixed GitHub API host and makes bounded read requests", async () => {
    const { fetcher, calls } = fakeFetch(
      jsonResponse({
        name: "repo",
        owner: { login: "octocat" },
        default_branch: "main",
        private: false,
      }),
    );
    const reader = new GitHubRepositoryReader({ token: "github-token", fetcher });

    await expect(reader.getRepository("octocat", "repo")).resolves.toEqual({
      owner: "octocat",
      name: "repo",
      defaultBranch: "main",
      isPrivate: false,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url.origin).toBe("https://api.github.com");
    expect(calls[0].url.pathname).toBe("/repos/octocat/repo");
    expect(calls[0].init?.method).toBe("GET");
    expect(calls[0].init?.redirect).toBe("error");
    expect(new Headers(calls[0].init?.headers).get("authorization")).toBe("Bearer github-token");
  });

  it("limits branch results to one page and returns text file content", async () => {
    const branchResponse = jsonResponse(
      [
        {
          name: "main",
          commit: { sha: "a".repeat(40) },
        },
      ],
      200,
      { link: '<https://api.github.com/next>; rel="next"' },
    );
    const { fetcher: branchesFetch, calls: branchCalls } = fakeFetch(branchResponse);
    const branches = await new GitHubRepositoryReader({
      token: "token",
      fetcher: branchesFetch,
    }).listBranches("octocat", "repo");

    expect(branchCalls[0].url.searchParams.get("per_page")).toBe("100");
    expect(branches).toEqual({
      branches: [{ name: "main", target: "a".repeat(40) }],
      truncated: true,
    });

    const { fetcher, calls } = fakeFetch(jsonResponse(githubFile("hello\nworld")));
    const file = await new GitHubRepositoryReader({ token: "token", fetcher }).readFile(
      "octocat",
      "repo",
      "src/a b.txt",
      "feature/read-me",
    );

    expect(calls[0].url.origin).toBe("https://api.github.com");
    expect(calls[0].url.pathname).toBe("/repos/octocat/repo/contents/src/a%20b.txt");
    expect(calls[0].url.searchParams.get("ref")).toBe("feature/read-me");
    expect(file).toEqual({
      path: "src/a b.txt",
      ref: "feature/read-me",
      content: "hello\nworld",
    });
  });

  it("rejects unsafe path input without making a request", async () => {
    const { fetcher, calls } = fakeFetch(jsonResponse({}));
    const reader = new GitHubRepositoryReader({ token: "token", fetcher });

    await expect(reader.readFile("octocat", "repo", "../secret", "main")).rejects.toMatchObject({
      name: "ScmReadError",
      code: "invalid_input",
    });
    expect(calls).toHaveLength(0);
  });

  it("reports HTTP, malformed response, and oversized body failures explicitly", async () => {
    const notFound = new GitHubRepositoryReader({
      token: "token",
      fetcher: fakeFetch(new Response(null, { status: 404 })).fetcher,
    });
    await expect(notFound.getRepository("octocat", "missing")).rejects.toMatchObject({
      code: "not_found",
      status: 404,
    });

    const malformed = new GitHubRepositoryReader({
      token: "token",
      fetcher: fakeFetch(new Response("{", { status: 200 })).fetcher,
    });
    await expect(malformed.getRepository("octocat", "repo")).rejects.toMatchObject({ code: "invalid_response" });

    const oversized = new GitHubRepositoryReader({
      token: "token",
      fetcher: fakeFetch(
        new Response("{}", {
          status: 200,
          headers: { "content-length": String(1024 * 1024 + 1) },
        }),
      ).fetcher,
    });
    await expect(oversized.getRepository("octocat", "repo")).rejects.toMatchObject({ code: "response_too_large" });

    const oversizedStream = new GitHubRepositoryReader({
      token: "token",
      fetcher: fakeFetch(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(1024 * 1024 + 1));
              controller.close();
            },
          }),
        ),
      ).fetcher,
    });
    await expect(oversizedStream.getRepository("octocat", "repo")).rejects.toMatchObject({
      code: "response_too_large",
    });
  });

  it("rejects unexpected repository identity and invalid file encoding", async () => {
    const wrongRepository = new GitHubRepositoryReader({
      token: "token",
      fetcher: fakeFetch(
        jsonResponse({
          name: "different",
          owner: { login: "octocat" },
          default_branch: "main",
          private: false,
        }),
      ).fetcher,
    });
    await expect(wrongRepository.getRepository("octocat", "repo")).rejects.toMatchObject({ code: "invalid_response" });

    const badEncoding = new GitHubRepositoryReader({
      token: "token",
      fetcher: fakeFetch(
        jsonResponse({
          type: "file",
          encoding: "base64",
          content: "not base64!",
          size: 2,
        }),
      ).fetcher,
    });
    await expect(badEncoding.readFile("octocat", "repo", "file.txt", "main")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});
