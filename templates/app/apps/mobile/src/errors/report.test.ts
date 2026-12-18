import { installErrorReporting, reportError } from "./report";

const base = { apiUrl: "https://api.example.com", fatal: false, version: "1.2.3", updateId: null };

function fakeFetch() {
  return jest.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 }));
}
function sentBody(f: ReturnType<typeof fakeFetch>) {
  return JSON.parse(String(f.mock.calls[0]?.[1]?.body));
}

test("posts the report to the API's /errors route", async () => {
  const f = fakeFetch();
  const error = new Error("boom");
  error.stack = "Error: boom\n at x";
  await reportError(error, { ...base, fatal: true, updateId: "abc", fetcher: f as unknown as typeof fetch });
  expect(f).toHaveBeenCalledTimes(1);
  expect(f.mock.calls[0]?.[0]).toBe("https://api.example.com/errors");
  expect(f.mock.calls[0]?.[1]?.method).toBe("POST");
  expect(sentBody(f)).toEqual({
    message: "boom",
    stack: "Error: boom\n at x",
    fatal: true,
    version: "1.2.3",
    updateId: "abc",
  });
});

test("cuts a long message to 500 and a long stack to 2000", async () => {
  const f = fakeFetch();
  const error = new Error("m".repeat(900));
  error.stack = "s".repeat(5000);
  await reportError(error, { ...base, fetcher: f as unknown as typeof fetch });
  const body = sentBody(f);
  expect(body.message).toHaveLength(500);
  expect(body.stack).toHaveLength(2000);
});

test("a fetch that rejects is swallowed", async () => {
  const f = jest.fn(async () => {
    throw new Error("offline");
  });
  await expect(
    reportError(new Error("x"), { ...base, fetcher: f as unknown as typeof fetch }),
  ).resolves.toBeUndefined();
});

test("a thrown string becomes the message, with no stack", async () => {
  const f = fakeFetch();
  await reportError("plain text", { ...base, fetcher: f as unknown as typeof fetch });
  const body = sentBody(f);
  expect(body.message).toBe("plain text");
  expect(body.stack).toBeUndefined();
});

test("an empty message is replaced, because the API refuses an empty one", async () => {
  const f = fakeFetch();
  await reportError(new Error(""), { ...base, fetcher: f as unknown as typeof fetch });
  expect(sentBody(f).message).not.toBe("");
});

test("installErrorReporting reports, then calls the previous handler", async () => {
  const calls: string[] = [];
  const previous = jest.fn(() => {
    calls.push("previous");
  });
  const f = jest.fn(async () => {
    calls.push("report");
    return new Response(null, { status: 204 });
  });
  let installed: ((e: unknown, fatal?: boolean) => void) | undefined;
  const errorUtils = {
    getGlobalHandler: () => previous,
    setGlobalHandler: (h: (e: unknown, fatal?: boolean) => void) => {
      installed = h;
    },
  };
  installErrorReporting({ ...base, fetcher: f as unknown as typeof fetch, errorUtils });
  const error = new Error("crash");
  installed?.(error, true);
  expect(previous).toHaveBeenCalledWith(error, true);
  expect(calls).toEqual(["report", "previous"]);
  expect(
    JSON.parse(String((f.mock.calls[0] as unknown[])[1] && ((f.mock.calls[0] as unknown[])[1] as RequestInit).body)),
  ).toMatchObject({
    message: "crash",
    fatal: true,
  });
});

test("a second install does not chain a second handler", () => {
  let fresh: typeof import("./report") | undefined;
  jest.isolateModules(() => {
    fresh = require("./report");
  });
  const set = jest.fn();
  const errorUtils = { getGlobalHandler: () => jest.fn(), setGlobalHandler: set };
  fresh?.installErrorReporting({ ...base, errorUtils });
  fresh?.installErrorReporting({ ...base, errorUtils });
  expect(set).toHaveBeenCalledTimes(1);
});
