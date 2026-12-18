import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorsRoute, resetErrorsLimit } from "./errors.route.ts";

function post(body: string) {
  return errorsRoute.request("/errors", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

describe("POST /errors", () => {
  let spy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetErrorsLimit();
    spy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("answers 204 with no body and logs one phone-error line", async () => {
    const res = await post(
      JSON.stringify({ message: "boom", stack: "at x", fatal: true, version: "1.2.0", updateId: "u-1" }),
    );
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(spy.mock.calls[0]?.[0] as string)).toEqual({
      kind: "phone-error",
      message: "boom",
      stack: "at x",
      fatal: true,
      version: "1.2.0",
      updateId: "u-1",
    });
  });

  it("cuts message to 500 and stack to 2000 characters", async () => {
    await post(JSON.stringify({ message: "m".repeat(900), stack: "s".repeat(5000) }));
    const line = JSON.parse(spy.mock.calls[0]?.[0] as string);
    expect(line.message).toHaveLength(500);
    expect(line.stack).toHaveLength(2000);
  });

  it("refuses a body over 8192 bytes with 413 and logs nothing", async () => {
    const res = await post(JSON.stringify({ message: "x".repeat(9 * 1024) }));
    expect(res.status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
  });

  it("answers 400 for bad JSON or a missing message", async () => {
    expect((await post("{nope")).status).toBe(400);
    expect((await post(JSON.stringify({ stack: "x" }))).status).toBe(400);
    expect((await post(JSON.stringify({ message: 5 }))).status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it("answers 429 from the 31st report in a minute and logs nothing for it", async () => {
    for (let i = 0; i < 30; i++) expect((await post(JSON.stringify({ message: "e" }))).status).toBe(204);
    const res = await post(JSON.stringify({ message: "e" }));
    expect(res.status).toBe(429);
    expect(await res.text()).toBe("");
    expect(spy).toHaveBeenCalledTimes(30);
  });

  it("answers 413 for a 9 KB streamed body with no Content-Length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(9 * 1024)));
        controller.close();
      },
    });
    const res = await errorsRoute.request(
      new Request("http://x/errors", { method: "POST", body: stream, duplex: "half" } as RequestInit),
    );
    expect(res.status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
  });

  it("answers 413 when Content-Length understates a larger body", async () => {
    const res = await errorsRoute.request("/errors", {
      method: "POST",
      headers: { "content-length": "10" },
      body: JSON.stringify({ message: "x".repeat(9 * 1024) }),
    });
    expect(res.status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
  });

  it("accepts a body of exactly 8192 bytes", async () => {
    const pad = 8192 - JSON.stringify({ message: "", stack: "" }).length;
    const body = JSON.stringify({ message: "m", stack: "s".repeat(pad - 1) });
    expect(new TextEncoder().encode(body).length).toBe(8192);
    expect((await post(body)).status).toBe(204);
  });

  it("answers 400 for an empty message", async () => {
    expect((await post(JSON.stringify({ message: "" }))).status).toBe(400);
  });

  it("counts bad requests toward the cap: 30 bad ones, then a valid one gets 429", async () => {
    for (let i = 0; i < 30; i++) expect((await post("{nope")).status).toBe(400);
    expect((await post(JSON.stringify({ message: "e" }))).status).toBe(429);
    expect(spy).not.toHaveBeenCalled();
  });
});
