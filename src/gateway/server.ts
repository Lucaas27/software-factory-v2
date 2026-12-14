import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { ConnectionStore } from "../storage/connections.ts";
import { ProtectedStore } from "../storage/protected.ts";
import { SignInStore } from "../storage/sign-ins.ts";
import { createGateway } from "./handler.ts";
import { createProxy } from "./proxy.ts";

async function serve(
  handle: (request: Request) => Promise<Response>,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
): Promise<void> {
  const headers = new Headers();

  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value !== undefined) {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
  }

  const hasBody = incoming.method === "POST";
  const response = await handle(
    new Request(`http://gateway${incoming.url ?? "/"}`, {
      method: incoming.method ?? "GET",
      headers,
      ...(hasBody ? { body: Readable.toWeb(incoming) as ReadableStream, duplex: "half" as const } : {}),
    }),
  );

  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  outgoing.end(Buffer.from(await response.arrayBuffer()));
}

/** Listens for jobs. It is reachable only inside the Compose network: no port of it is published. */
export function startGateway(options: {
  databasePath: string;
  secretKey: Buffer;
  host: string;
  port: number;
  enabled?: boolean;
  // The forwarding proxy for protected secrets, and where its certificate authority is.
  proxyPort?: number;
  authorityDirectory?: string;
}): Server {
  const connections = new ConnectionStore(options.databasePath, { secretKey: options.secretKey });
  const signIns = new SignInStore(options.databasePath, { secretKey: options.secretKey });
  const handle = createGateway({
    connections,
    signIns,
    secretKey: options.secretKey,
    ...(options.enabled === undefined ? {} : { enabled: options.enabled }),
  });
  const server = createServer((incoming, outgoing) => {
    serve(handle, incoming, outgoing).catch((error: unknown) => {
      // The message may name an address or a file, never a token: tokens travel only in headers.
      console.error("Gateway request failed:", error instanceof Error ? error.name : "unknown error");

      if (!outgoing.headersSent) {
        outgoing.writeHead(500);
      }

      outgoing.end();
    });
  });

  server.on("close", () => {
    connections.close();
    signIns.close();
  });
  server.listen(options.port, options.host);

  if (options.proxyPort !== undefined && options.authorityDirectory) {
    const store = new ProtectedStore(options.databasePath, { secretKey: options.secretKey });
    const proxy = createProxy({
      store,
      secretKey: options.secretKey,
      authorityDirectory: options.authorityDirectory,
      ...(options.enabled === undefined ? {} : { enabled: options.enabled }),
    });
    proxy.on("close", () => store.close());
    proxy.listen(options.proxyPort, options.host);
    // Closing the gateway closes both.
    const close = server.close.bind(server);
    const closeAll = server.closeAllConnections.bind(server);
    server.close = (done) => {
      proxy.close(() => close(done));
      return server;
    };
    server.closeAllConnections = () => {
      proxy.closeAllConnections();
      closeAll();
    };
  }

  return server;
}
