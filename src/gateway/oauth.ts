import { createHash } from "node:crypto";
import { z } from "zod";
import type { ConnectionStore } from "../storage/connections.ts";
import type { Client, SignInStore, Tokens } from "../storage/sign-ins.ts";
import { readText, UpstreamError } from "./mcp.ts";
import { addressProblem, remoteFetch } from "./remote.ts";

// Browser sign-in as the MCP authorization specification (2025-11-25) describes it: the server says which
// authorization server guards it, the factory registers itself there and asks with PKCE. Every address in that chain
// comes from outside, so each is fetched with the guarded fetch.

/** Why signing in cannot be done. The message is the factory's own and may be shown to the person. */
export class SignInError extends Error {}
export class SignInNeededError extends UpstreamError {
  constructor(name: string) {
    super(`${name} needs you to sign in again in Settings.`);
  }
}

const maxBytes = 1_000_000;
const timeoutMs = 20_000;
// A token with less than this left is renewed first.
const renewBeforeMs = 60_000;
const lockMs = 30_000;
const noDetails = "The server's sign-in details cannot be used";

export type Metadata = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  resource: string;
  scope: string | null;
  authMethods: string[];
  issParameter: boolean;
};

const httpsAddress = z
  .string()
  .max(2_000)
  .refine((value) => addressProblem(value) === null);

async function get(url: string, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher(url, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }

  try {
    return JSON.parse(await readText(response, maxBytes));
  } catch {
    return null;
  }
}

/** The quoted value of a parameter in a `WWW-Authenticate` header, or null. */
function challengeValue(header: string, name: string): string | null {
  return new RegExp(`(?:^|[\\s,])${name}="([^"]*)"`).exec(header)?.[1] ?? null;
}

export async function discover(serverUrl: string, fetcher: typeof fetch = remoteFetch as typeof fetch) {
  const server = new URL(serverUrl);
  const response = await fetcher(serverUrl, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "software-factory", version: "1" },
      },
    }),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  await response.body?.cancel();
  const challenge = response.headers.get("www-authenticate") ?? "";
  const path = server.pathname.replace(/\/$/, "");
  const named = challengeValue(challenge, "resource_metadata");
  const places = [
    ...(named ? [named] : []),
    ...(path ? [`${server.origin}/.well-known/oauth-protected-resource${path}`] : []),
    `${server.origin}/.well-known/oauth-protected-resource`,
  ];
  let protectedResource: unknown = null;

  for (const place of places) {
    protectedResource = addressProblem(place) ? null : await get(place, fetcher);

    if (protectedResource) {
      break;
    }
  }

  const described = z
    .object({
      resource: httpsAddress,
      authorization_servers: z.array(httpsAddress).min(1),
      scopes_supported: z.array(z.string().max(200)).max(1_000).optional(),
    })
    .safeParse(protectedResource);

  if (!described.success) {
    throw new SignInError("This server does not offer browser sign-in. Use a token.");
  }

  // A token is made for the resource named here. Were it another server's, this one would be handed a token for it.
  const resource = new URL(described.data.resource);
  const within = resource.pathname.replace(/\/$/, "");

  if (resource.origin !== server.origin || !(path === within || path.startsWith(`${within}/`))) {
    throw new SignInError("The server asks to sign in for another server's address, so it was refused");
  }

  const authorizationServer = described.data.authorization_servers[0]!;
  const issuerUrl = new URL(authorizationServer);
  const issuerPath = issuerUrl.pathname.replace(/\/$/, "");
  const candidates = issuerPath
    ? [
        `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`,
        `${issuerUrl.origin}/.well-known/openid-configuration${issuerPath}`,
        `${issuerUrl.origin}${issuerPath}/.well-known/openid-configuration`,
      ]
    : [
        `${issuerUrl.origin}/.well-known/oauth-authorization-server`,
        `${issuerUrl.origin}/.well-known/openid-configuration`,
      ];
  let authorization: unknown = null;

  for (const place of candidates) {
    authorization = await get(place, fetcher);

    if (authorization) {
      break;
    }
  }

  const parsed = z
    .object({
      issuer: z.string(),
      authorization_endpoint: httpsAddress,
      token_endpoint: httpsAddress,
      registration_endpoint: httpsAddress.optional(),
      code_challenge_methods_supported: z.array(z.string()).optional(),
      token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
      scopes_supported: z.array(z.string()).optional(),
      authorization_response_iss_parameter_supported: z.boolean().optional(),
    })
    .safeParse(authorization);

  if (!parsed.success || parsed.data.issuer.replace(/\/$/, "") !== authorizationServer.replace(/\/$/, "")) {
    throw new SignInError(noDetails);
  }

  const found = parsed.data;
  // The person, the code and the tokens go to these, so they must be the authorization server's own.
  const endpoints = [found.authorization_endpoint, found.token_endpoint, found.registration_endpoint];

  if (endpoints.some((endpoint) => endpoint && new URL(endpoint).origin !== issuerUrl.origin)) {
    throw new SignInError(noDetails);
  }

  if (!found.code_challenge_methods_supported?.includes("S256")) {
    throw new SignInError("The server's sign-in does not support PKCE, so it was refused");
  }

  if (!found.registration_endpoint) {
    throw new SignInError("This server does not let apps register for sign-in. Use a token.");
  }

  const asked = challengeValue(challenge, "scope")?.split(" ") ?? described.data.scopes_supported ?? [];
  // Without it some services give no refresh token, and the sign-in would end within the hour.
  const lasting = asked.length && found.scopes_supported?.includes("offline_access") ? ["offline_access"] : [];
  const scope = [...new Set([...asked, ...lasting])].filter(Boolean).join(" ");

  return {
    issuer: found.issuer,
    authorizationEndpoint: found.authorization_endpoint,
    tokenEndpoint: found.token_endpoint,
    registrationEndpoint: found.registration_endpoint,
    resource: described.data.resource,
    scope: scope || null,
    authMethods: found.token_endpoint_auth_methods_supported ?? ["client_secret_basic"],
    issParameter: found.authorization_response_iss_parameter_supported === true,
  } satisfies Metadata;
}

export async function register(
  metadata: Metadata,
  redirectUri: string,
  fetcher: typeof fetch = remoteFetch as typeof fetch,
): Promise<Client> {
  const methods = ["none", "client_secret_basic", "client_secret_post"] as const;
  const wanted = methods.find((method) => metadata.authMethods.includes(method)) ?? "client_secret_basic";
  const response = await fetcher(metadata.registrationEndpoint, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Software factory",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: wanted,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const refused = new SignInError("The server did not let the factory register for sign-in. Use a token.");

  if (!response.ok) {
    await response.body?.cancel();
    throw refused;
  }

  const registered = z
    .object({
      client_id: z.string().min(1).max(2_000),
      client_secret: z.string().max(2_000).optional(),
      token_endpoint_auth_method: z.enum(methods).optional(),
    })
    .safeParse(await readText(response, maxBytes).then(JSON.parse, () => null));

  if (!registered.success) {
    throw refused;
  }

  const { client_id: clientId, client_secret: secret, token_endpoint_auth_method: given } = registered.data;
  const authMethod = given ?? (secret ? (wanted === "none" ? "client_secret_basic" : wanted) : "none");

  return {
    issuer: metadata.issuer,
    authorizationEndpoint: metadata.authorizationEndpoint,
    tokenEndpoint: metadata.tokenEndpoint,
    resource: metadata.resource,
    scope: metadata.scope,
    clientId,
    clientSecret: secret ?? null,
    authMethod,
    redirectUri,
    issParameter: metadata.issParameter,
  };
}

/** Where the person is sent. The verifier stays here; only its digest goes along. */
export function authorizeUrl(client: Client, flow: { state: string; verifier: string }): string {
  const url = new URL(client.authorizationEndpoint);
  const parameters = {
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    state: flow.state,
    code_challenge: createHash("sha256").update(flow.verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: client.resource,
    ...(client.scope ? { scope: client.scope } : {}),
  };

  for (const [name, value] of Object.entries(parameters)) {
    url.searchParams.set(name, value);
  }

  return url.href;
}

async function grant(
  client: Client,
  fields: Record<string, string>,
  fetcher: typeof fetch,
  now: number,
): Promise<Tokens> {
  const form = new URLSearchParams({ ...fields, resource: client.resource, client_id: client.clientId });
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/x-www-form-urlencoded",
  };

  if (client.authMethod === "client_secret_basic") {
    const pair = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret ?? "")}`;
    headers.authorization = `Basic ${Buffer.from(pair).toString("base64")}`;
  } else if (client.authMethod === "client_secret_post") {
    form.set("client_secret", client.clientSecret ?? "");
  }

  const response = await fetcher(client.tokenEndpoint, {
    method: "POST",
    headers,
    body: form.toString(),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await readText(response, maxBytes).then(JSON.parse, () => null);

  // A refused grant ends a sign-in, however the service words it. Anything else may pass.
  if (response.status === 400 || response.status === 401) {
    throw new SignInError("The service did not accept the sign-in");
  }

  if (!response.ok) {
    throw new UpstreamError("The sign-in service did not answer.");
  }

  const given = z
    .object({
      access_token: z
        .string()
        .max(16_000)
        .regex(/^[\x21-\x7e]+$/),
      refresh_token: z.string().max(16_000).optional(),
      // Refusing the answer over these would lose a refresh token the service has already replaced.
      token_type: z
        .string()
        .regex(/^bearer$/i)
        .optional(),
      expires_in: z.coerce.number().positive().optional().catch(undefined),
    })
    .safeParse(body);

  if (!given.success) {
    throw new UpstreamError("The sign-in service did not answer.");
  }

  const { access_token: access, refresh_token: refresh, expires_in: seconds } = given.data;

  return { access, refresh: refresh ?? null, expiresAt: seconds ? now + Math.floor(seconds * 1_000) : 0 };
}

export function exchange(
  client: Client,
  answer: { code: string; verifier: string },
  fetcher: typeof fetch = remoteFetch as typeof fetch,
  now = Date.now(),
): Promise<Tokens> {
  return grant(
    client,
    {
      grant_type: "authorization_code",
      code: answer.code,
      code_verifier: answer.verifier,
      redirect_uri: client.redirectUri,
    },
    fetcher,
    now,
  );
}

/**
 * What to call a connection with: its address and token, renewing a browser sign-in that is about to run out, or one
 * the server has just refused (`rejected`). One process renews at a time; the others wait for what it brings.
 */
export async function credential(
  deps: {
    connections: Pick<ConnectionStore, "secret" | "find">;
    signIns: SignInStore;
    fetcher?: typeof fetch;
    now?: (() => number) | undefined;
  },
  name: string,
  options: { rejected?: string | undefined } = {},
): Promise<{ url: string; token: string | null; version?: number } | null> {
  const { connections, signIns, fetcher = remoteFetch as typeof fetch, now = Date.now } = deps;
  const secret = connections.secret(name);
  const connection = connections.find(name);

  if (!secret || !connection || connection.auth !== "oauth") {
    return secret;
  }

  const id = connection.id;
  const deadline = Date.now() + lockMs;

  while (Date.now() < deadline) {
    const signIn = signIns.tokens(id);
    const client = signIns.client(id);

    if (!signIn || !client || signIn.needed) {
      throw new SignInNeededError(name);
    }

    const refused = options.rejected === signIn.access;

    if (!refused && !(signIn.expiresAt && signIn.expiresAt - now() < renewBeforeMs)) {
      return { url: secret.url, token: signIn.access, version: signIn.version };
    }

    if (!signIn.refresh) {
      if (refused || signIn.expiresAt <= now()) {
        signIns.needSignIn(id, signIn.version);
        throw new SignInNeededError(name);
      }

      return { url: secret.url, token: signIn.access, version: signIn.version };
    }

    if (signIns.claimRefresh(id, signIn.version, Date.now(), Date.now() + lockMs)) {
      try {
        const tokens = await grant(
          client,
          { grant_type: "refresh_token", refresh_token: signIn.refresh },
          fetcher,
          now(),
        );
        // A service that sends no new refresh token means the old one still holds.
        const renewed = { ...tokens, refresh: tokens.refresh ?? signIn.refresh };

        // Signed in again meanwhile: what was renewed belongs to the old sign-in, so read the new one.
        if (!signIns.renew(id, signIn.version, renewed)) {
          continue;
        }

        return { url: secret.url, token: tokens.access, version: signIn.version + 1 };
      } catch (error) {
        if (error instanceof SignInError) {
          signIns.needSignIn(id, signIn.version);

          // Does nothing if the person has signed in again meanwhile, which the next turn then finds.
          if (signIns.tokens(id)?.version !== signIn.version) {
            continue;
          }

          throw new SignInNeededError(name);
        }

        signIns.releaseRefresh(id);

        // Renewing was early: the token in hand still works.
        if (!refused && signIn.expiresAt > now()) {
          return { url: secret.url, token: signIn.access, version: signIn.version };
        }

        throw new UpstreamError(`${name} did not answer.`);
      }
    }

    await new Promise((done) => setTimeout(done, 50));
  }

  // Someone else's renewal is taking too long; the token in hand will do while it holds.
  const held = signIns.tokens(id);

  if (held && !held.needed && held.access !== options.rejected && held.expiresAt > now()) {
    return { url: secret.url, token: held.access, version: held.version };
  }

  throw new UpstreamError(`${name} did not answer.`);
}
