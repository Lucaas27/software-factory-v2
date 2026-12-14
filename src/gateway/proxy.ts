// The forwarding proxy for secrets the factory keeps. A job's tools are pointed at it; it opens encrypted traffic only
// for the hosts of that job's protected secrets, puts the real value where the stand-in was, and passes everything else
// through untouched. It serves nothing without a running job's pass, and reaches only public addresses.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TLSSocket } from "node:tls";
import type { ProtectedStore, Swap } from "../storage/protected.ts";
import { contextFor } from "./authority.ts";
import { attemptIdFrom } from "./pass.ts";
import { guardedLookup, publicAddress } from "./remote.ts";
import { inward, outward, replaced, scrubber, swapHeaders } from "./swap.ts";

// A body that may carry a stand-in is held in memory to be rewritten.
const maxBodyBytes = 10_000_000;
const idleTimeoutMs = 10 * 60_000;
// Headers that speak of one connection, not of the request.
const hopByHop = ["connection", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer", "upgrade"];

type Opened = { host: string; attemptId: string };

const status = (socket: Duplex, line: string, extra = "") =>
  socket.end(`HTTP/1.1 ${line}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);

const connectPublic = (host: string, port: number) => netConnect({ host, port, lookup: guardedLookup() as never });

async function readBody(request: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    size += (chunk as Buffer).length;

    if (size > maxBodyBytes) {
      return null;
    }

    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks);
}

export function createProxy(options: {
  store: ProtectedStore;
  secretKey: Buffer;
  authorityDirectory: string;
  // False when sign-in is off or agents have no user of their own.
  enabled?: boolean;
  now?: () => number;
  // How it reaches the outside; only tests change these.
  connect?: (host: string, port: number) => Socket;
  request?: typeof httpsRequest;
}): Server {
  const {
    store,
    secretKey,
    authorityDirectory,
    enabled = true,
    now = Date.now,
    connect = connectPublic,
    request: send = httpsRequest,
  } = options;
  const opened = new WeakMap<object, Opened>();
  const sockets = new Set<Duplex>();
  const holds = (swap: Swap, host: string) => swap.hosts.includes(host);

  async function forward(incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
    const { host, attemptId } = opened.get(incoming.socket)!;
    const refuse = (code: number) => {
      outgoing.writeHead(code, { connection: "close", "content-length": "0" });
      outgoing.end();
    };
    // Looked up again for every request: the attempt may have ended while the connection stayed open.
    const access = store.access(attemptId, now());

    if (!access) {
      return refuse(403);
    }

    // A full address in the request line could name another site to the server.
    if (!incoming.url?.startsWith("/")) {
      return refuse(400);
    }

    const here = access.swaps.filter((swap) => holds(swap, host));
    const swapped = swapHeaders(incoming.headers, outward(here));
    const headers = swapped.headers;
    const used = new Set(
      here.filter((swap) => swapHeaders(incoming.headers, outward([swap])).changed).map((swap) => swap.name),
    );

    for (const name of [...hopByHop, "expect", "range", "if-range"]) {
      delete headers[name];
    }

    // The host is the one that was opened, and the answer must be readable to be searched.
    headers.host = host;
    headers["accept-encoding"] = "identity";

    let body: Buffer | undefined;
    const inBody = here.filter((swap) => swap.inBody);

    if (inBody.length && !["GET", "HEAD"].includes(incoming.method ?? "GET")) {
      const given = await readBody(incoming);

      if (!given) {
        return refuse(413);
      }

      const text = given.toString("latin1");
      const pairs = outward(inBody);

      for (const [index, swap] of inBody.entries()) {
        if (text.includes(pairs[index]![0])) {
          used.add(swap.name);
        }
      }

      body = Buffer.from(replaced(text, pairs), "latin1");
      delete headers["transfer-encoding"];
      headers["content-length"] = String(body.length);
    }

    const record = (result: "ok" | "failed") => {
      // A use that cannot be written down must not take the gateway, and every job's calls, with it.
      try {
        for (const name of used) {
          store.log({
            jobId: access.jobId,
            generation: access.generation,
            name,
            request: `${incoming.method} ${host}`,
            status: result,
          });
        }
      } catch (error) {
        console.error("A protected secret's use was not logged:", error instanceof Error ? error.name : "unknown");
      }
    };
    const back = [...inward(access.swaps), ...swapped.back];

    await new Promise<void>((done) => {
      const fail = () => {
        record("failed");

        if (outgoing.headersSent) {
          outgoing.destroy();
        } else {
          refuse(502);
        }

        done();
      };
      const upstream = send(
        {
          host,
          port: 443,
          servername: host,
          method: incoming.method,
          path: incoming.url,
          headers,
          lookup: guardedLookup() as never,
        },
        (answer) => {
          const encoding = answer.headers["content-encoding"];

          if (encoding && encoding !== "identity") {
            answer.destroy();
            fail();
            return;
          }

          // What the service sent may not be fit to send on, and this runs outside the request's own promise.
          try {
            const received = swapHeaders(answer.headers, back).headers;

            for (const name of [...hopByHop, "transfer-encoding"]) {
              delete received[name];
            }

            outgoing.writeHead(answer.statusCode ?? 502, received);
          } catch {
            answer.destroy();
            fail();
            return;
          }

          record((answer.statusCode ?? 502) < 400 ? "ok" : "failed");
          pipeline(answer, scrubber(back), outgoing)
            .catch(() => outgoing.destroy())
            .finally(done);
        },
      );

      upstream.setTimeout(idleTimeoutMs, () => upstream.destroy(new Error("The service did not answer")));
      upstream.on("error", fail);
      // Only when the job gave up: a finished request's connection is kept for the next one.
      outgoing.on("close", () => outgoing.writableFinished || upstream.destroy());

      if (body) {
        upstream.end(body);
      } else {
        incoming.pipe(upstream);
      }
    });
  }

  // Speaks HTTP inside the connections that were opened. It never listens on its own.
  const inner = createServer((incoming, outgoing) => {
    forward(incoming, outgoing).catch((error: unknown) => {
      // The message may name an address, never a value: values travel only in headers and bodies.
      console.error("Proxy request failed:", error instanceof Error ? error.name : "unknown error");
      outgoing.destroy();
    });
  });
  inner.on("upgrade", (_incoming, socket) => status(socket, "501 Not Implemented"));

  async function open(incoming: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (!enabled) {
      return void status(socket, "503 Service Unavailable");
    }

    const basic = /^Basic (\S+)$/i.exec(incoming.headers["proxy-authorization"] ?? "")?.[1];
    const pass = basic ? /^job:(.+)$/.exec(Buffer.from(basic, "base64").toString("utf8"))?.[1] : undefined;
    const attemptId = pass ? attemptIdFrom(secretKey, pass) : null;
    const access = attemptId ? store.access(attemptId, now()) : null;

    if (!access || !attemptId) {
      return void status(socket, "407 Proxy Authentication Required", 'Proxy-Authenticate: Basic realm="factory"\r\n');
    }

    const target = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(incoming.url ?? "");
    const host = target?.[1]
      ?.replace(/^\[|\]$/g, "")
      .replace(/\.$/, "")
      .toLowerCase();

    if (!host || target![2] !== "443" || (isIP(host) && !publicAddress(host))) {
      return void status(socket, "403 Forbidden");
    }

    if (access.swaps.some((swap) => holds(swap, host))) {
      const secureContext = await contextFor(authorityDirectory, host);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");

      if (head.length) {
        socket.unshift(head);
      }

      const secure = new TLSSocket(socket as Socket, {
        isServer: true,
        secureContext,
        ALPNProtocols: ["http/1.1"],
      });
      secure.on("error", () => secure.destroy());
      opened.set(secure, { host, attemptId });
      inner.emit("connection", secure);
      return;
    }

    const upstream = connect(host, 443);
    let joined = false;
    upstream.on("error", (error) => {
      if (joined) {
        socket.destroy();
      } else {
        status(socket, error.message.endsWith("is not public") ? "403 Forbidden" : "502 Bad Gateway");
      }
    });
    upstream.once("connect", () => {
      joined = true;
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    socket.on("close", () => upstream.destroy());
  }

  const server = createServer((_incoming, outgoing) => {
    // Only encrypted traffic is carried.
    outgoing.writeHead(403, { "content-length": "0" });
    outgoing.end();
  });

  server.on("connect", (incoming, socket, head) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    open(incoming, socket, head).catch((error: unknown) => {
      console.error("Proxy connection failed:", error instanceof Error ? error.name : "unknown error");
      socket.destroy();
    });
  });

  // Opened connections are no longer the server's own, so closing all of them includes these.
  const closeAll = server.closeAllConnections.bind(server);
  server.closeAllConnections = () => {
    closeAll();

    for (const socket of sockets) {
      socket.destroy();
    }
  };

  return server;
}
