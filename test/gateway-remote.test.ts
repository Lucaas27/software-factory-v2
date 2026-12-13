import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { guardedLookup, publicAddress, remoteFetch } from "../src/gateway/remote.ts";

test("only addresses on the public internet are public", () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::ffff:8.8.8.8",
    "64:ff9b::a00:1",
    "2002:a00:1::",
    "not-an-address",
  ]) {
    expect(publicAddress(address), address).toBe(false);
  }
  for (const address of ["8.8.8.8", "104.18.0.1", "2606:4700::1111"]) {
    expect(publicAddress(address), address).toBe(true);
  }
});

const resolving = (...addresses: string[]) =>
  ((_host: string, _options: unknown, done: (error: null, found: { address: string; family: number }[]) => void) =>
    done(
      null,
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    )) as never;

function looked(lookup: ReturnType<typeof guardedLookup>, all: boolean) {
  return new Promise((resolve, reject) => {
    lookup("example.com", { all }, (error: Error | null, ...found: unknown[]) =>
      error ? reject(error) : resolve(found),
    );
  });
}

test("a name is connected to exactly the public address it gave, and to none if any answer is private", async () => {
  await expect(looked(guardedLookup(resolving("8.8.8.8")), false)).resolves.toEqual(["8.8.8.8", 4]);
  await expect(looked(guardedLookup(resolving("8.8.8.8")), true)).resolves.toEqual([
    [{ address: "8.8.8.8", family: 4 }],
  ]);
  await expect(looked(guardedLookup(resolving("8.8.8.8", "127.0.0.1")), true)).rejects.toThrow(/not public/);
  await expect(looked(guardedLookup(resolving("169.254.169.254")), false)).rejects.toThrow(/not public/);
});

const server = createServer((request, response) => {
  if (request.url === "/moved") {
    response.writeHead(302, { location: "http://127.0.0.1/" }).end();
    return;
  }

  if (request.url === "/switch") {
    response.writeHead(101, { upgrade: "other", connection: "upgrade" }).end();
    return;
  }

  if (request.url === "/odd") {
    response.writeHead(600).end("odd");
    return;
  }

  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
    response.end(JSON.stringify({ method: request.method, auth: request.headers.authorization, body }));
  });
});
beforeAll(() => new Promise<void>((done) => server.listen(0, "127.0.0.1", done)));
afterAll(() => new Promise((done) => server.close(done)));

const seen: { lookup?: unknown }[] = [];
/** Stands in for TLS: the request goes to the local server, with the options the guard asked for. */
const transport = ((url: URL, options: Record<string, unknown>, onResponse: never) => {
  seen.push(options);
  const { lookup: _lookup, ...rest } = options;
  return httpRequest(
    { ...rest, host: "127.0.0.1", port: (server.address() as AddressInfo).port, path: url.pathname },
    onResponse,
  );
}) as never;

test("a request carries its method, headers and body, through a guarded lookup", async () => {
  const response = await remoteFetch(
    "https://example.com/mcp",
    { method: "POST", headers: { authorization: "Bearer t" }, body: "hello" },
    { transport },
  );

  expect(response.status).toBe(200);
  expect(response.headers.get("mcp-session-id")).toBe("s1");
  expect(await response.json()).toEqual({ method: "POST", auth: "Bearer t", body: "hello" });
  expect(seen.at(-1)?.lookup).toBeTypeOf("function");
});

test("plain http, a user in the address, a private address and a redirect are refused", async () => {
  const count = seen.length;
  for (const url of [
    "http://example.com/mcp",
    "https://user:pass@example.com/mcp",
    "https://127.0.0.1/mcp",
    "https://[::1]/mcp",
    "https://169.254.169.254/",
  ]) {
    await expect(remoteFetch(url, {}, { transport }), url).rejects.toThrow();
  }
  expect(seen).toHaveLength(count);
  await expect(remoteFetch("https://example.com/moved", {}, { transport })).rejects.toThrow(/redirect/);
});

test("a server that tries to switch protocols fails the call instead of hanging it", async () => {
  await expect(remoteFetch("https://example.com/switch", {}, { transport })).rejects.toThrow(/did not answer/);
});

test("a status outside the known range fails the call", async () => {
  await expect(remoteFetch("https://example.com/odd", {}, { transport })).rejects.toThrow(/did not answer/);
});
