import { z } from "zod";
import type { ConnectionStore } from "../storage/connections.ts";
import { attemptIdFrom } from "./pass.ts";
import { supabaseTools, supabaseUrl } from "./supabase.ts";

// The gateway stands between a job and the service it was given. The job shows its pass; the gateway checks what is
// switched on, passes on only what reads, and adds the token the job never sees.

const maxRequestBytes = 1_000_000;
const maxAnswerBytes = 8_000_000;
const upstreamTimeoutMs = 120_000;
// Per attempt. Past it, one job could push everyone's earlier calls out of the log, or bury its own.
const maxCallsPerAttempt = 500;
const overLimit = "This job has made too many calls to its connections.";
const requests = new Set(["initialize", "ping", "tools/list", "tools/call"]);
const notifications = new Set(["notifications/initialized", "notifications/cancelled"]);
const forwarded = ["mcp-session-id", "mcp-protocol-version"];
const tokenRefused = "Supabase refused the factory's token. Replace it in Settings.";
const noAnswer = "Supabase did not answer.";

const messageInput = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

type Message = z.infer<typeof messageInput>;
type Answer = { jsonrpc: "2.0"; id: string | number; result?: any; error?: unknown };

class UpstreamError extends Error {}
class TooLargeError extends Error {}

const empty = (status: number) => new Response(null, { status });

async function readText(source: Request | Response, limit: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;

  const reader = source.body?.getReader();

  while (reader) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    size += value.byteLength;

    if (size > limit) {
      await reader.cancel();
      throw new TooLargeError();
    }

    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/** The message answering `id`, from a plain or a streamed reply. Anything else the server sent is dropped. */
function answerTo(id: string | number, type: string, text: string): Answer {
  const candidates = type.includes("text/event-stream")
    ? text.split(/\r?\n\r?\n/).map((event) =>
        event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5))
          .join("\n"),
      )
    : [text];

  for (const candidate of candidates) {
    if (!candidate.trim()) {
      continue;
    }

    const value = JSON.parse(candidate) as Answer;

    if (value?.id === id && (value.result !== undefined || value.error !== undefined)) {
      return value;
    }
  }

  throw new UpstreamError(noAnswer);
}

/** Keeps only what the factory offers the agent: no capability beyond tools, and no tool that writes. */
function narrowed(method: string, answer: Answer): Answer {
  if (answer.error !== undefined) {
    return answer;
  }

  if (method === "initialize") {
    const { protocolVersion, serverInfo, capabilities } = answer.result;

    return { ...answer, result: { protocolVersion, serverInfo, capabilities: { tools: capabilities?.tools } } };
  }

  if (method === "tools/list") {
    const tools = (answer.result.tools as { name: string }[]).filter((tool) => supabaseTools.has(tool.name));

    return { ...answer, result: { ...answer.result, tools } };
  }

  return answer;
}

export function createGateway(options: {
  connections: ConnectionStore;
  secretKey: Buffer;
  fetcher?: typeof fetch;
  now?: () => number;
}): (request: Request) => Promise<Response> {
  const { connections, secretKey, fetcher = fetch, now = Date.now } = options;

  function json(body: unknown, token: string, headers: Record<string, string> = {}, status = 200): Response {
    // A service that echoes what it was sent must not hand the token to the job.
    const text = token ? JSON.stringify(body).replaceAll(token, "[hidden]") : JSON.stringify(body);

    return new Response(text, { status, headers: { "content-type": "application/json", ...headers } });
  }

  const failure = (id: string | number, code: number, message: string) => ({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });

  async function send(
    request: Request,
    secret: { projectRef: string; token: string },
    method: "POST" | "DELETE",
    body?: Message,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${secret.token}`,
    };

    for (const name of forwarded) {
      const value = request.headers.get(name);

      if (value) {
        headers[name] = value;
      }
    }

    const response = await fetcher(supabaseUrl(secret.projectRef), {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(upstreamTimeoutMs),
    });

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new UpstreamError(tokenRefused);
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new UpstreamError(noAnswer);
    }

    return response;
  }

  // Calls let through and not yet on the log, by attempt: those made all at once must count against the limit too.
  const pending = new Map<string, number>();

  return async (request) => {
    const name = /^\/mcp\/([a-z][a-z0-9-]{0,30})$/.exec(new URL(request.url).pathname)?.[1];

    if (!name) {
      return empty(404);
    }

    const pass = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    const attemptId = pass ? attemptIdFrom(secretKey, pass) : null;
    const access = attemptId ? connections.access(attemptId, now()) : null;

    if (!access) {
      return empty(401);
    }

    // There is no stream to listen on; every answer comes back on the request that asked.
    if (request.method !== "POST" && request.method !== "DELETE") {
      return empty(405);
    }

    let message: Message | undefined;

    if (request.method === "POST") {
      try {
        message = messageInput.parse(JSON.parse(await readText(request, maxRequestBytes)));
      } catch (error) {
        return empty(error instanceof TooLargeError ? 413 : 400);
      }
    }

    const tool = message?.method === "tools/call" ? String(message.params?.name ?? "") : null;
    const made = () => connections.callsMade(access.jobId, access.generation);
    // Tool calls are all logged. Opening a session and listing tools only when they fail, or a refused token would
    // leave the job with no sign of why it had no connection.
    const entry =
      tool ?? (message?.method === "initialize" || message?.method === "tools/list" ? message.method : null);
    const log = (status: "ok" | "refused" | "failed") => {
      const count = entry === null || (tool === null && status === "ok") ? undefined : made();

      if (count === undefined || count > maxCallsPerAttempt) {
        return;
      }

      // The one row past the limit says that the rest are not listed.
      const full = count === maxCallsPerAttempt;
      connections.logCall({
        jobId: access.jobId,
        generation: access.generation,
        connection: name,
        tool: full ? "(call limit reached)" : entry!,
        status: full ? "refused" : status,
      });
    };

    // Read on every call, so switching a connection off takes effect on the next one.
    if (!connections.forRepository(access.repositoryId).some((item) => item.name === name)) {
      log("refused");
      return empty(404);
    }

    let token = "";
    let admitted = false;

    try {
      const secret = connections.secret(name);

      if (!secret) {
        return empty(404);
      }

      token = secret.token;

      if (!message) {
        await (await send(request, secret, "DELETE")).body?.cancel();
        return empty(204);
      }

      const { id, method } = message;

      if (notifications.has(method) && id === undefined) {
        await (await send(request, secret, "POST", message)).body?.cancel();
        return empty(202);
      }

      // A request without an id would get no answer, and so could slip past the checks and the log.
      if (id === undefined) {
        return empty(method.startsWith("notifications/") ? 202 : 400);
      }

      if (!requests.has(method)) {
        return json(failure(id, -32601, "The factory does not pass this on"), token);
      }

      if (tool !== null) {
        const waiting = pending.get(attemptId!) ?? 0;

        if (made() + waiting >= maxCallsPerAttempt) {
          // Nothing in flight: put the marker on the log, once.
          if (waiting === 0) {
            log("refused");
          }

          return json(failure(id, -32000, overLimit), token);
        }

        pending.set(attemptId!, waiting + 1);
        admitted = true;
      }

      if (tool !== null && !supabaseTools.has(tool)) {
        log("refused");
        return json(failure(id, -32602, "The factory only passes on tools that read"), token);
      }

      const sent = method === "initialize" ? { ...message, params: { ...message.params, capabilities: {} } } : message;
      const response = await send(request, secret, "POST", sent);
      const answer = narrowed(
        method,
        answerTo(id, response.headers.get("content-type") ?? "", await readText(response, maxAnswerBytes)),
      );
      const session = response.headers.get("mcp-session-id");

      log(answer.error !== undefined || answer.result?.isError ? "failed" : "ok");

      return json(answer, token, session ? { "mcp-session-id": session } : {});
    } catch (error) {
      log("failed");
      const reason = error instanceof UpstreamError ? error.message : noAnswer;

      return message?.id === undefined ? empty(502) : json(failure(message.id, -32000, reason), token);
    } finally {
      if (admitted) {
        const left = pending.get(attemptId!)! - 1;

        if (left) {
          pending.set(attemptId!, left);
        } else {
          pending.delete(attemptId!);
        }
      }
    }
  };
}
