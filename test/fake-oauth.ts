// An MCP server that signs people in by browser, with its authorization server, as one `fetch`.
export const server = "https://mcp.example.com/mcp";
export const issuer = "https://auth.example.com";

export type Seen = { url: string; method: string; headers: Headers; body: string };

export function fakeOauth(
  options: {
    challenge?: string | null;
    resource?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    token?: (form: URLSearchParams, seen: Seen) => Response | Promise<Response>;
    expiresIn?: number;
  } = {},
) {
  const seen: Seen[] = [];
  let issued = 0;
  const valid = new Set<string>();
  const next = () => {
    issued++;
    valid.add(`access-${issued}`);

    return Response.json({
      access_token: `access-${issued}`,
      refresh_token: `refresh-${issued}`,
      token_type: "Bearer",
      expires_in: options.expiresIn ?? 3_600,
    });
  };
  const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const item = {
      url: url.href,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: String(init.body ?? ""),
    };
    seen.push(item);

    if (url.origin === new URL(server).origin && url.pathname === "/mcp") {
      const token = item.headers.get("authorization")?.replace("Bearer ", "");

      if (!token || !valid.has(token)) {
        const challenge =
          options.challenge === undefined
            ? `Bearer resource_metadata="${url.origin}/meta", scope="read write"`
            : options.challenge;

        return new Response("no", { status: 401, headers: challenge ? { "www-authenticate": challenge } : {} });
      }

      const message = JSON.parse(item.body) as { id?: number; method: string };

      if (message.id === undefined) {
        return new Response(null, { status: 202 });
      }

      const result = message.method === "tools/list" ? { tools: [{ name: "read" }] } : { content: [] };

      return Response.json({ jsonrpc: "2.0", id: message.id, result });
    }

    if (url.pathname === "/meta" || url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource: server, authorization_servers: [issuer], ...options.resource });
    }

    if (url.href === `${issuer}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        scopes_supported: ["read", "write", "offline_access"],
        authorization_response_iss_parameter_supported: true,
        ...options.metadata,
      });
    }

    if (url.href === `${issuer}/register`) {
      return Response.json({ client_id: "factory-client", client_secret: "client-secret" }, { status: 201 });
    }

    if (url.href === `${issuer}/token`) {
      const form = new URLSearchParams(item.body);

      return options.token ? options.token(form, item) : next();
    }

    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  return { fetcher, seen, valid, next, tokens: () => seen.filter((item) => item.url === `${issuer}/token`) };
}
