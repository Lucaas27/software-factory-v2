import { afterEach, describe, expect, it, vi } from "vitest";
import { createJob } from "../src/components/dashboard/api";
import { isHoldRequest } from "../src/components/work/new-job-dialog";

afterEach(() => vi.unstubAllGlobals());

describe("saving a new job on hold", () => {
  it("treats only the Save on hold button as a hold request", () => {
    expect(isHoldRequest({ name: "intent", value: "hold" })).toBe(true);
    expect(isHoldRequest({ name: "intent", value: "create" })).toBe(false);
    expect(isHoldRequest(null)).toBe(false);
    expect(isHoldRequest(undefined)).toBe(false);
    expect(isHoldRequest({})).toBe(false);
  });

  it("sends held to the server only when asked", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const input = {
      repositoryId: "repo",
      title: "T",
      description: "",
      provider: "claude" as const,
      workerId: null,
      changeType: "feat" as const,
    };

    await createJob({ ...input, held: true }, "11111111-1111-4111-8111-111111111111");
    await createJob(input, "22222222-2222-4222-8222-222222222222");

    const bodies = fetchMock.mock.calls.map((call) =>
      JSON.parse(String((call as unknown as [string, RequestInit])[1].body)),
    );
    expect(bodies[0].held).toBe(true);
    expect(bodies[1].held).toBeUndefined();
  });
});
