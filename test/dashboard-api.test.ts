import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createJob,
  DashboardApiError,
  listJobs,
  listRepositories,
  registerRepository,
} from "../src/components/dashboard/api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("dashboard API", () => {
  it("passes opaque cursors through URL encoding and reads each page", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          jobs: [],
          nextCursor: "next",
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(listJobs("a+b/=")).resolves.toEqual({ items: [], nextCursor: "next" });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/jobs?limit=100&cursor=a%2Bb%2F%3D");
  });

  it("rejects malformed or repeated pagination responses", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ repositories: [], nextCursor: "same" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ repositories: [{}], nextCursor: null })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(listRepositories("same")).rejects.toBeInstanceOf(DashboardApiError);
    await expect(listRepositories()).rejects.toBeInstanceOf(DashboardApiError);
  });

  it("rejects records missing required version, worker, or repository creation time", async () => {
    const job = {
      id: "job",
      repositoryId: "repo",
      title: "title",
      description: "",
      provider: "claude",
      state: "queued",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const repository = {
      id: "repo",
      provider: "github",
      owner: "owner",
      name: "name",
      defaultBranch: "main",
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ jobs: [job], nextCursor: null })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ jobs: [{ ...job, version: 1 }], nextCursor: null })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ repositories: [repository], nextCursor: null })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(listJobs()).rejects.toBeInstanceOf(DashboardApiError);
    await expect(listJobs()).rejects.toBeInstanceOf(DashboardApiError);
    await expect(listRepositories()).rejects.toBeInstanceOf(DashboardApiError);
  });

  it("keeps the supplied idempotency key and payload across job retries", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const job = {
      repositoryId: "repo",
      title: "title",
      description: "line one\nline two",
      provider: "claude" as const,
      workerId: null,
      changeType: "feat" as const,
    };
    await createJob(job, "idempotency-key");
    await createJob(job, "idempotency-key");
    expect(fetchMock.mock.calls[0][1].headers["Idempotency-Key"]).toBe("idempotency-key");
    expect(fetchMock.mock.calls[0][1].body).toBe(fetchMock.mock.calls[1][1].body);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).description).toBe("line one\nline two");
  });

  it("encodes repository path segments and sends only the branch body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await registerRepository({ provider: "github", owner: "owner", name: "name", defaultBranch: "main" });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/repositories/github/owner/name");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ defaultBranch: "main" });
  });

  it("rejects invalid repository path segments without making a request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      registerRepository({
        provider: "github",
        owner: "owner",
        name: "..",
        defaultBranch: "main",
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not turn denied or failed requests into successful empty pages", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    await expect(listJobs()).rejects.toMatchObject({ status: 401 });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));
    await expect(listJobs()).rejects.toMatchObject({ status: null });
  });
});
