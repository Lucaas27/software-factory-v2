// What makes a job's tools use the factory's proxy, for jobs that hold stand-ins.
import type { AgentProvider } from "../agents/runner.ts";
import { modelHosts } from "../secrets/protect.ts";

export function proxyEnvironment(options: {
  provider: AgentProvider;
  proxyUrl: string;
  pass: string;
  certificatePath: string;
  bundlePath: string;
  gatewayUrl?: string;
}): Record<string, string> {
  const url = new URL(options.proxyUrl);
  url.username = "job";
  url.password = options.pass;
  const proxy = url.href.replace(/\/$/, "");
  // The agent's own model traffic and the factory's gateway stay off the proxy.
  const direct = [
    "localhost",
    "127.0.0.1",
    ...(options.gatewayUrl ? [new URL(options.gatewayUrl).hostname] : []),
    ...modelHosts[options.provider],
  ].join(",");

  return {
    HTTPS_PROXY: proxy,
    https_proxy: proxy,
    NO_PROXY: direct,
    no_proxy: direct,
    // Node adds this one to its own list; the others replace a tool's list, so they name the system's plus ours.
    NODE_EXTRA_CA_CERTS: options.certificatePath,
    NODE_USE_ENV_PROXY: "1",
    SSL_CERT_FILE: options.bundlePath,
    CURL_CA_BUNDLE: options.bundlePath,
    REQUESTS_CA_BUNDLE: options.bundlePath,
    GIT_SSL_CAINFO: options.bundlePath,
  };
}
