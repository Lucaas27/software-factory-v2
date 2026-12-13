import type { ToolInfo } from "../storage/connections.ts";
import { answerTo, readText } from "./mcp.ts";
import { remoteFetch } from "./remote.ts";

// Asks a server what it offers, so the person can tick tools. What it says is its own claim: names are cut off, text
// shortened, and "read only" only pre-fills the form.

const maxTools = 500;
const maxPages = 20;
const maxDescription = 300;
const maxBytes = 8_000_000;
const timeoutMs = 30_000;

export async function listTools(
  server: { url: string; token: string | null },
  fetcher: typeof fetch = remoteFetch as typeof fetch,
): Promise<ToolInfo[]> {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...(server.token ? { authorization: `Bearer ${server.token}` } : {}),
  };
  const signal = AbortSignal.timeout(timeoutMs);
  let id = 0;

  async function send(method: string, params?: object, notification = false): Promise<any> {
    const message = { jsonrpc: "2.0", ...(notification ? {} : { id: ++id }), method, ...(params ? { params } : {}) };
    const response = await fetcher(server.url, {
      method: "POST",
      headers,
      body: JSON.stringify(message),
      redirect: "error",
      signal,
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        response.status === 401 || response.status === 403
          ? "The server refused the sign-in"
          : "The server did not answer",
      );
    }

    const session = response.headers.get("mcp-session-id");

    if (session) {
      headers["mcp-session-id"] = session;
    }

    const text = await readText(response, maxBytes);

    if (notification) {
      return;
    }

    const answer = answerTo(id, response.headers.get("content-type") ?? "", text);

    if (!answer || answer.error !== undefined) {
      throw new Error("The server did not answer");
    }

    return answer.result;
  }

  const session = await send("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "software-factory", version: "1" },
  });

  if (typeof session?.protocolVersion === "string") {
    headers["mcp-protocol-version"] = session.protocolVersion;
  }

  await send("notifications/initialized", undefined, true);

  const tools: ToolInfo[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < maxPages && tools.length < maxTools; page++) {
    const result = await send("tools/list", cursor ? { cursor } : undefined);

    for (const tool of Array.isArray(result?.tools) ? result.tools : []) {
      const { token } = server;
      const named = typeof tool?.name === "string" && /^[\x21-\x7e]{1,128}$/.test(tool.name);

      // A server can put what it was sent into its own text; the token must not be stored or shown that way.
      if (named && !(token && tool.name.includes(token))) {
        const text = typeof tool.description === "string" ? tool.description : "";
        tools.push({
          name: tool.name,
          description: (token ? text.replaceAll(token, "[hidden]") : text).slice(0, maxDescription),
          readOnly: tool.annotations?.readOnlyHint === true,
        });
      }
    }

    cursor = typeof result?.nextCursor === "string" ? result.nextCursor : undefined;

    if (!cursor) {
      break;
    }
  }

  return tools.slice(0, maxTools);
}
