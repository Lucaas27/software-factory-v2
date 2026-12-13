import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { ConnectionStore } from "../storage/connections.ts";
import { SignInStore } from "../storage/sign-ins.ts";
import { createGateway } from "./handler.ts";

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

  return server;
}
