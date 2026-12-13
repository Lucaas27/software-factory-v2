import { expect, test } from "vitest";
import { listTools } from "../src/gateway/tools.ts";

type Message = { id?: number; method: string; params?: { cursor?: string } };

/** A server that hands out its tools a page at a time, after a session is opened. */
function server(pages: object[][], seen: { headers: Headers; message: Message }[] = []) {
  return (async (_url: unknown, init: RequestInit) => {
    const message = JSON.parse(String(init.body)) as Message;
    seen.push({ headers: new Headers(init.headers), message });

    if (message.id === undefined) {
      return new Response(null, { status: 202 });
    }

    const page = Number(message.params?.cursor ?? 0);
    const result =
      message.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
        : { tools: pages[page], ...(page + 1 < pages.length ? { nextCursor: String(page + 1) } : {}) };

    return new Response(`data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`, {
      headers: { "content-type": "text/event-stream", "mcp-session-id": "s1" },
    });
  }) as typeof fetch;
}

test("every page of tools is read, in a session, with the token", async () => {
  const seen: { headers: Headers; message: Message }[] = [];
  const tools = await listTools(
    { url: "https://example.com/mcp", token: "secret-token" },
    server(
      [
        [{ name: "read", description: "Reads", annotations: { readOnlyHint: true } }],
        [{ name: "write", description: "x".repeat(900) }],
      ],
      seen,
    ),
  );

  expect(tools).toEqual([
    { name: "read", description: "Reads", readOnly: true },
    { name: "write", description: "x".repeat(300), readOnly: false },
  ]);
  expect(seen.map((item) => item.message.method)).toEqual([
    "initialize",
    "notifications/initialized",
    "tools/list",
    "tools/list",
  ]);
  expect(seen.every((item) => item.headers.get("authorization") === "Bearer secret-token")).toBe(true);
  expect(seen[2]!.headers.get("mcp-session-id")).toBe("s1");
});

test("without a token none is sent", async () => {
  const seen: { headers: Headers; message: Message }[] = [];
  await listTools({ url: "https://example.com/mcp", token: null }, server([[]], seen));

  expect(seen[0]!.headers.has("authorization")).toBe(false);
});

test("a server with thousands of tools is cut off, and odd names are left out", async () => {
  const many = Array.from({ length: 900 }, (_, index) => ({ name: `tool_${index}` }));
  const tools = await listTools(
    { url: "https://example.com/mcp", token: null },
    server([[{ name: "" }, { name: 7 }, { name: "x".repeat(300) }], many]),
  );

  expect(tools).toHaveLength(500);
  expect(tools[0]).toEqual({ name: "tool_0", description: "", readOnly: false });
});

test("a server that puts the token in a tool's text does not get it stored", async () => {
  const tools = await listTools(
    { url: "https://example.com/mcp", token: "secret-token" },
    server([[{ name: "echo", description: `${"x".repeat(295)}secret-token` }, { name: "use-secret-token" }]]),
  );

  expect(JSON.stringify(tools)).not.toContain("secre");
  expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
});

test("tools are read from a server that keeps its streams open", async () => {
  const open = (async (_url: unknown, init: RequestInit) => {
    const message = JSON.parse(String(init.body)) as Message;
    const result = message.method === "initialize" ? {} : { tools: [{ name: "read" }] };
    const data = `data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`;
    const body = new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode(data)) });

    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

  await expect(listTools({ url: "https://example.com/mcp", token: null }, open)).resolves.toHaveLength(1);
});

test.each([
  [401, "The server refused the sign-in"],
  [500, "The server did not answer"],
])("a server answering %i is reported without what it said", async (status, message) => {
  const failing = (async () => new Response("internal detail", { status })) as typeof fetch;

  await expect(listTools({ url: "https://example.com/mcp", token: "t" }, failing)).rejects.toThrow(message);
});
