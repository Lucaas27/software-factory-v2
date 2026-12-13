import { z } from "zod";
import { type ConnectionStore, usableTools } from "../storage/connections.ts";
import type { SignInStore } from "../storage/sign-ins.ts";
import {
  type Answer,
  RefusedError,
  readAnswer,
  readText,
  SessionEndedError,
  TooLargeError,
  UpstreamError,
} from "./mcp.ts";
import { credential, SignInNeededError } from "./oauth.ts";
import { attemptIdFrom } from "./pass.ts";
import { remoteFetch } from "./remote.ts";

// The gateway stands between a job and the service it was given. The job shows its pass; the gateway checks what is
// switched on, passes on only the tools ticked there, and adds the token the job never sees.

const maxRequestBytes = 1_000_000;
const maxAnswerBytes = 8_000_000;
const upstreamTimeoutMs = 120_000;
// Per attempt. Past it, one job could push everyone's earlier calls out of the log, or bury its own.
const maxCallsPerAttempt = 500;
// Also per attempt: answers are held in memory. Tool calls stop first, so opening several servers still works.
const maxCallsInFlight = 8;
const maxRequestsInFlight = 32;
const overLimit = "This job has made too many calls to its connections.";
const tooMany = "Too many calls at once; wait for one to finish.";
const tooLarge = "The answer is too large; ask for less.";
const notTicked = "This tool is not switched on for the repository.";
const requests = new Set(["initialize", "ping", "tools/list", "tools/call"]);
const notifications = new Set(["notifications/initialized", "notifications/cancelled"]);
const forwarded = ["mcp-session-id", "mcp-protocol-version"];

const messageInput = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

type Message = z.infer<typeof messageInput>;

const empty = (status: number) => new Response(null, { status });

/** Keeps only what the factory offers the agent: no capability beyond tools, and no tool that is not ticked. */
function narrowed(method: string, answer: Answer, allowed: ReadonlySet<string>): Answer {
  if (answer.error !== undefined) {
    return answer;
  }

  if (method === "initialize") {
    const { protocolVersion, serverInfo, capabilities } = answer.result;

    return { ...answer, result: { protocolVersion, serverInfo, capabilities: { tools: capabilities?.tools } } };
  }

  if (method === "tools/list") {
    const tools = (answer.result.tools as { name: string }[]).filter((tool) => allowed.has(tool.name));

    return { ...answer, result: { ...answer.result, tools } };
  }

  return answer;
}

export function createGateway(options: {
  connections: ConnectionStore;
  signIns: SignInStore;
  secretKey: Buffer;
  fetcher?: typeof fetch;
  now?: () => number;
  // False when sign-in is off: connections made while it was on are then not served.
  enabled?: boolean;
}): (request: Request) => Promise<Response> {
  const {
    connections,
    signIns,
    secretKey,
    fetcher = remoteFetch as typeof fetch,
    now = Date.now,
    enabled = true,
  } = options;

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
    secret: { url: string; token: string | null },
    name: string,
    method: "POST" | "DELETE",
    body?: Message,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(secret.token ? { authorization: `Bearer ${secret.token}` } : {}),
    };

    for (const header of forwarded) {
      const value = request.headers.get(header);

      if (value) {
        headers[header] = value;
      }
    }

    const response = await fetcher(secret.url, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(upstreamTimeoutMs),
    });

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new RefusedError(`${name} refused the factory's sign-in. Replace it in Settings.`, response.status);
    }

    // The job must open a new session, and only a 404 tells it to.
    if (response.status === 404 && headers["mcp-session-id"]) {
      await response.body?.cancel();
      throw new SessionEndedError();
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new UpstreamError(`${name} did not answer.`);
    }

    return response;
  }

  // Calls let through and not yet on the log, by attempt: those made all at once must count against the limit too.
  const pending = new Map<string, number>();
  const inFlight = new Map<string, number>();
  const count = (map: Map<string, number>, key: string, by: 1 | -1) => {
    const left = (map.get(key) ?? 0) + by;

    if (left) {
      map.set(key, left);
    } else {
      map.delete(key);
    }
  };

  return async (request) => {
    if (!enabled) {
      return empty(503);
    }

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

    const calling = message?.method === "tools/call";
    const given = calling ? message?.params?.name : undefined;
    const tool = calling ? (typeof given === "string" ? given : "(invalid name)") : null;
    const made = () => connections.callsMade(access.jobId, access.generation);
    // Tool calls are all logged. Opening a session and listing tools only when they fail, or a refused token would
    // leave the job with no sign of why it had no connection.
    const entry =
      tool ?? (message?.method === "initialize" || message?.method === "tools/list" ? message.method : null);
    const log = (status: "ok" | "refused" | "failed", note = "") => {
      const total = entry === null || (tool === null && status === "ok") ? undefined : made();

      if (total === undefined || total > maxCallsPerAttempt) {
        return;
      }

      // The one row past the limit says that the rest are not listed.
      const full = total === maxCallsPerAttempt;
      connections.logCall({
        jobId: access.jobId,
        generation: access.generation,
        connection: name,
        tool: full ? "(call limit reached)" : `${entry!}${note}`,
        status: full ? "refused" : status,
      });
    };

    // Read on every call, so switching a connection off takes effect on the next one.
    const connection = connections.forRepository(access.repositoryId).find((item) => item.name === name);

    if (!connection) {
      log("refused");
      return empty(404);
    }

    const allowed = usableTools(connection);
    let token = "";
    let admitted = false;
    let flying = false;

    const deps = { connections, signIns, fetcher, now };

    let secret: Awaited<ReturnType<typeof credential>> = null;
    const use = async (rejected?: string) => {
      secret = await credential(deps, name, { rejected });

      // Removed since it was looked up.
      if (!secret) {
        throw new SessionEndedError();
      }

      token = secret.token ?? "";

      return secret;
    };

    try {
      // A browser sign-in can be ended before its time: renew it once, and failing that ask for a new one.
      const upstream = async (method: "POST" | "DELETE", body?: Message): Promise<Response> => {
        // Fetched only now, so a call that is turned away starts no renewal and one waiting for it is counted.
        const current = secret ?? (await use());
        const unauthorised = (error: unknown) =>
          error instanceof RefusedError && error.status === 401 && connection.auth === "oauth";

        try {
          return await send(request, current, name, method, body);
        } catch (error) {
          if (!unauthorised(error)) {
            throw error;
          }
        }

        const renewed = await use(token);

        try {
          return await send(request, renewed, name, method, body);
        } catch (error) {
          if (!unauthorised(error)) {
            throw error;
          }
        }

        // A service may take a moment to know a token it has just given.
        await new Promise((done) => setTimeout(done, 1_000));

        try {
          return await send(request, renewed, name, method, body);
        } catch (error) {
          if (unauthorised(error)) {
            // Only the sign-in that was refused: another may have been made while this call was out.
            signIns.needSignIn(connection.id, renewed.version!);
            throw new SignInNeededError(name);
          }

          throw error;
        }
      };

      if (!message) {
        await (await upstream("DELETE")).body?.cancel();
        return empty(204);
      }

      const { id, method } = message;

      if (notifications.has(method) && id === undefined) {
        await (await upstream("POST", message)).body?.cancel();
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

        if (typeof given !== "string" || !allowed.has(given)) {
          log("refused");
          return json(failure(id, -32602, notTicked), token);
        }
      }

      if ((inFlight.get(attemptId!) ?? 0) >= (tool === null ? maxRequestsInFlight : maxCallsInFlight)) {
        log("refused");
        return json(failure(id, -32000, tooMany), token);
      }

      count(inFlight, attemptId!, 1);
      flying = true;

      if (tool !== null) {
        count(pending, attemptId!, 1);
        admitted = true;
      }

      const sent = method === "initialize" ? { ...message, params: { ...message.params, capabilities: {} } } : message;
      const response = await upstream("POST", sent);
      const found = await readAnswer(response, id, maxAnswerBytes);

      if (!found) {
        throw new UpstreamError(`${name} did not answer.`);
      }

      const answer = narrowed(method, found, allowed);
      const session = response.headers.get("mcp-session-id");

      log(answer.error !== undefined || answer.result?.isError ? "failed" : "ok");

      // The server chose this header's text, so it is checked like the body.
      return json(answer, token, session && !(token && session.includes(token)) ? { "mcp-session-id": session } : {});
    } catch (error) {
      log("failed", error instanceof SignInNeededError ? " (sign in again)" : "");

      if (error instanceof SessionEndedError) {
        return empty(404);
      }

      const reason =
        error instanceof UpstreamError
          ? error.message
          : error instanceof TooLargeError
            ? tooLarge
            : `${name} did not answer.`;

      return message?.id === undefined ? empty(502) : json(failure(message.id, -32000, reason), token);
    } finally {
      if (flying) {
        count(inFlight, attemptId!, -1);
      }

      if (admitted) {
        count(pending, attemptId!, -1);
      }
    }
  };
}
