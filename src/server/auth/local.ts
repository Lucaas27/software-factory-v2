// Local mode: a request that reaches the server straight from this machine needs no sign-in.
// A request counts as local only when its Host is a loopback name and it carries no sign of a proxy or tunnel.
// A tunnel, reverse proxy or other machine therefore still gets the normal sign-in (or none at all, which is a
// refusal when no provider is configured). Hosted deployments never set FACTORY_LOCAL_MODE.

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Next.js adds x-forwarded-* headers of its own to every request, describing the socket it was reached on.
// Those are checked for what they say below. These other headers only ever come from a proxy or tunnel.
const proxyHeaders = [
  "forwarded",
  "x-real-ip",
  "x-original-host",
  "via",
  "cf-connecting-ip",
  "cf-ray",
  "cf-visitor",
  "true-client-ip",
];

export function loopbackHost(headers: Headers): string | null {
  const host = headers.get("host");

  if (!host || host.length > 100 || !/^(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?$/.test(host)) {
    return null;
  }

  return loopbackHosts.has(host.replace(/:[0-9]{1,5}$/, "")) ? host : null;
}

function loopbackAddress(value: string): boolean {
  const address = value.trim().replace(/^::ffff:/i, "");

  return address === "::1" || /^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(address);
}

function forwardedLikeDirect(headers: Headers, host: string): boolean {
  const addresses = headers.get("x-forwarded-for");
  const forwardedHost = headers.get("x-forwarded-host");
  const proto = headers.get("x-forwarded-proto");

  return (
    (addresses === null || addresses.split(",").every(loopbackAddress)) &&
    (forwardedHost === null || forwardedHost === host) &&
    (proto === null || proto === "http")
  );
}

export function isLocalRequest(headers: Headers): boolean {
  const host = loopbackHost(headers);

  return host !== null && proxyHeaders.every((name) => !headers.has(name)) && forwardedLikeDirect(headers, host);
}

export type LocalIdentity = { provider: "local" };
export const localIdentity: LocalIdentity = { provider: "local" };
