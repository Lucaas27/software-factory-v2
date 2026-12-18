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
});
