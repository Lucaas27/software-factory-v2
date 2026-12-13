import { type LookupAddress, lookup as resolveName } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";

// The only way the factory reaches an address a person or a server gave it. Such an address must not be able to point
// back at the factory, its network or the cloud's metadata service, so what is checked is the address connected to,
// at the moment of connecting: a name can answer differently a second time.

const notPublic = new BlockList();

for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  notPublic.addSubnet(network, prefix, "ipv4");
}

// IPv6 is the other way round: only global unicast is public, less the ranges that carry another address inside.
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const embedded6 = new BlockList();
embedded6.addSubnet("2001::", 32, "ipv6");
embedded6.addSubnet("2001:db8::", 32, "ipv6");
embedded6.addSubnet("2002::", 16, "ipv6");

export function publicAddress(address: string): boolean {
  const family = isIP(address);

  if (family === 4) {
    return !notPublic.check(address, "ipv4");
  }

  return family === 6 && global6.check(address, "ipv6") && !embedded6.check(address, "ipv6");
}

type Lookup = (
  host: string,
  options: { all?: boolean; family?: number },
  done: (error: Error | null, address?: string | LookupAddress[], family?: number) => void,
) => void;

export function guardedLookup(resolve: typeof resolveName = resolveName): Lookup {
  return (host, options, done) => {
    resolve(host, { ...options, all: true }, (error: Error | null, found: LookupAddress[]) => {
      if (error) {
        done(error);
      } else if (!found.length || !found.every((item) => publicAddress(item.address))) {
        done(new Error(`${host} is not public`));
      } else if (options.all) {
        done(null, found);
      } else {
        done(null, found[0]!.address, found[0]!.family);
      }
    });
  };
}

/** Why an address given for a server cannot be used, or null. Names are checked again when connected to. */
export function addressProblem(value: string): string | null {
  const url = URL.canParse(value) ? new URL(value) : null;

  if (url?.protocol !== "https:") {
    return "The address must start with https://";
  }

  if (url.username || url.password) {
    return "The address must not carry a user name or password";
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");

  return (isIP(host) && !publicAddress(host)) || host === "localhost" ? "The address must be a public one" : null;
}

/** `fetch`, for outside servers: HTTPS to a public address, and no redirects. */
export async function remoteFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  options: { transport?: typeof httpsRequest } = {},
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  const problem = addressProblem(url.href);

  if (problem) {
    throw new Error(problem);
  }

  const headers = Object.fromEntries(new Headers(init.headers));
  const body = typeof init.body === "string" ? init.body : undefined;

  if (body !== undefined) {
    headers["content-length"] = String(Buffer.byteLength(body));
  }

  const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = (options.transport ?? httpsRequest)(
      url,
      {
        method: init.method ?? "GET",
        headers,
        lookup: guardedLookup() as never,
        ...(init.signal ? { signal: init.signal } : {}),
      },
      resolve,
    );
    request.on("error", reject);
    // A server that switches protocols gives neither an answer nor an error. After an answer this does nothing.
    request.on("close", () => reject(new Error("The server did not answer")));
    request.end(body);
  });
  const status = incoming.statusCode ?? 502;

  if (status >= 300 && status < 400) {
    incoming.destroy();
    throw new Error("The server answered with a redirect, which is not followed");
  }

  // Outside this range there is no response to build, and the socket would be left open.
  if (status < 200 || status > 599) {
    incoming.destroy();
    throw new Error("The server did not answer");
  }

  const received = new Headers();

  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      received.append(name, item);
    }
  }

  const empty = status === 204 || status === 205;

  if (empty) {
    incoming.resume();
  }

  return new Response(empty ? null : (Readable.toWeb(incoming) as ReadableStream), { status, headers: received });
}
