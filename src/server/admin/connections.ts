import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  authorizeUrl,
  credential,
  discover,
  exchange,
  register,
  SignInError,
  SignInNeededError,
} from "../../gateway/oauth.ts";
import { listTools } from "../../gateway/tools.ts";
import { repositoryInput } from "../../repositories/model.ts";
import { connectionInput, usableTools } from "../../storage/connections.ts";
import { RequestError, readJson } from "../http.ts";
import type { AdminAction, Context, Handler, Params } from "./types.ts";

const headers = { "cache-control": "no-store" };
const choiceInput = z
  .object({
    choices: z
      .array(z.object({ connectionId: z.string().uuid(), tools: z.array(z.string().max(128)).max(500) }).strict())
      .max(200),
  })
  .strict();
const changeInput = z.object({ allowChanges: z.boolean() }).strict();
const refusedSignIn = "The server refused the sign-in";
const cookieName = "factory_sign_in";
// Lax, so it comes along when the service sends the browser back.
const flowCookie = (value: string, seconds: number) =>
  `${cookieName}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/api/v1/connections/oauth/callback; Max-Age=${seconds}`;

/** Connections to outside services: adding and removing them, switching them on per repository, and what jobs did. */
export function connectionHandlers(context: Context): Handler {
  const { jobs, repositories, connections, connectionsAllowed, log } = context;

  const { signIns, publicOrigin, oauthFetcher: fetcher } = context;

  /** Reads what the server offers and saves it. Returns why that failed, if it did. */
  async function readTools(id: string): Promise<string | undefined> {
    const { name } = connections!.get(id);

    try {
      const server = signIns
        ? await credential({ connections: connections!, signIns, ...(fetcher ? { fetcher } : {}) }, name)
        : connections!.secret(name);
      connections!.saveTools(id, await (context.listTools ?? listTools)(server!));
    } catch (error) {
      // Only these sentences leave: an error from below may name an address or worse.
      return error instanceof SignInNeededError || (error instanceof Error && error.message === refusedSignIn)
        ? error.message
        : "The server did not answer";
    }
  }

  /** The connection stays saved when its tools cannot be read, and the person is told why. */
  async function withTools(id: string, status = 200): Promise<Response> {
    const warning = await readTools(id);

    return Response.json({ connection: connections!.get(id), ...(warning ? { warning } : {}) }, { status, headers });
  }

  function browserSignIn() {
    if (!signIns || !publicOrigin) {
      throw new RequestError(409, "connections_unavailable", "Browser sign-in needs the factory's public address");
    }

    const origin = new URL(publicOrigin).origin;

    return { signIns, origin, redirectUri: `${origin}/api/v1/connections/oauth/callback` };
  }

  /** A sign-in asked for while changes were allowed can write, so switching them off meanwhile ends it. */
  const changesSwitchedOff = (before: { id: string; allowChanges: boolean }) =>
    before.allowChanges && !connections!.get(before.id).allowChanges;

  /** Sends the person to the service, keeping here what the answer must match. */
  async function startSignIn(id: string): Promise<Response> {
    const store = available();
    const { signIns, redirectUri } = browserSignIn();
    const found = store.get(id);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const binding = randomBytes(32).toString("base64url");

    try {
      const metadata = await discover(store.secret(found.name)!.url, fetcher);
      // Registered anew each time: a registration the service has forgotten would leave no way to sign in.
      const client = await register(metadata, redirectUri, fetcher);

      if (changesSwitchedOff(found)) {
        throw new SignInError("Changes were switched off meanwhile. Press Sign in again.");
      }

      signIns.startFlow({ state, binding, connectionId: id, verifier, client });

      return Response.json(
        {
          url: authorizeUrl(client, { state, verifier }),
          at: new URL(client.authorizationEndpoint).host,
          server: new URL(found.url).host,
        },
        { headers: { ...headers, "set-cookie": flowCookie(binding, 600) } },
      );
    } catch (error) {
      const why = error instanceof SignInError ? error.message : "The server did not answer";
      throw new RequestError(400, "sign_in_refused", why);
    }
  }

  async function finishSignIn(request: Request): Promise<Response> {
    available();
    const { signIns, origin } = browserSignIn();
    const done = (outcome: "done" | "failed" | "unlisted") =>
      new Response(null, {
        status: 303,
        headers: { ...headers, location: `${origin}/settings?signin=${outcome}`, "set-cookie": flowCookie("", 0) },
      });
    // The page only says "did not finish", so the log says why. The reasons are fixed sentences: no code, state or address.
    const failed = (reason: string) => {
      console.error(`[connections] sign-in failed: ${reason}`);
      return done("failed");
    };
    const query = new URL(request.url).searchParams;
    const state = query.get("state");
    const code = query.get("code");
    const binding = new RegExp(`(?:^|;\\s*)${cookieName}=([A-Za-z0-9_-]+)`).exec(
      request.headers.get("cookie") ?? "",
    )?.[1];
    const flow = state && binding ? signIns.takeFlow(state, binding) : null;

    if (!flow) {
      return failed(
        binding ? "this sign-in was not found or was already used" : "no sign-in was started in this browser",
      );
    }

    const { client } = flow;

    const issuer = query.get("iss");

    // Guards against an answer from a different service being taken for this one's.
    if (issuer === null ? client.issParameter : issuer !== client.issuer) {
      return failed("the answer came from a different service than the one asked");
    }

    if (query.has("error")) {
      const given = query.get("error") ?? "";

      return failed(`the service answered ${/^[a-z_]{1,40}$/.test(given) ? given : "with an error"}`);
    }

    if (!code || code.length > 4_096) {
      return failed("the answer carried no usable code");
    }

    try {
      const before = connections!.get(flow.connectionId);
      const tokens = await exchange(client, { code, verifier: flow.verifier }, fetcher);

      if (changesSwitchedOff(before)) {
        return failed("changes were switched off meanwhile");
      }

      signIns.saveSignIn(flow.connectionId, client, tokens);
    } catch (error) {
      // Only the kind of failure: a message from below may carry an address or a value.
      return failed(`the code could not be exchanged for a token (${error instanceof Error ? error.name : "error"})`);
    }

    log({ action: "connection.signed_in", summary: `Signed in to ${connections!.get(flow.connectionId).name}` });

    return done((await readTools(flow.connectionId)) ? "unlisted" : "done");
  }

  // Without sign-in anyone on the network could use one, and without its own user a job could read the token.
  function available() {
    if (!connections || !connectionsAllowed) {
      throw new RequestError(
        409,
        "connections_unavailable",
        "Connections need sign-in switched on and agents running as their own user",
      );
    }

    return connections;
  }

  return async (action: AdminAction, request: Request, params: Params): Promise<Response | undefined> => {
    if (action === "listJobCalls") {
      const id = z.string().uuid().parse(params.id);

      if (!jobs.get(id)) {
        throw new RequestError(404, "not_found", "Job not found");
      }

      return Response.json({ calls: connections?.calls(id) ?? [] }, { headers });
    }

    if (action === "listConnections") {
      // `allowed` also says whether secrets can be kept by the factory: the two have the same conditions.
      return Response.json(
        { connections: connections?.list() ?? [], allowed: Boolean(connectionsAllowed) },
        { headers },
      );
    }

    if (action === "addConnection") {
      const store = available();
      const input = connectionInput.safeParse(await readJson(request, 16_384));

      if (!input.success) {
        // What is wrong with an address is worth saying; the messages are the factory's own and name no value.
        const address = input.error.issues.find((issue) => issue.path[0] === "url" && issue.code === "custom");

        if (address) {
          throw new RequestError(400, "invalid_address", address.message);
        }

        const name = input.error.issues.find((issue) => issue.path[0] === "name" && issue.code === "custom");

        if (name) {
          throw new RequestError(400, "invalid_name", name.message);
        }

        throw input.error;
      }

      const added = store.add(input.data);
      log({ action: "connection.added", summary: `Added the connection ${added.name}` });

      return withTools(added.id, 201);
    }

    if (action === "startConnectionSignIn") {
      return startSignIn(z.string().uuid().parse(params.id));
    }

    if (action === "finishConnectionSignIn") {
      return finishSignIn(request);
    }

    if (action === "refreshConnectionTools") {
      return withTools(available().get(z.string().uuid().parse(params.id)).id);
    }

    if (action === "setConnection") {
      const id = z.string().uuid().parse(params.id);
      const { allowChanges } = changeInput.parse(await readJson(request, 1_024));
      const before = available().get(id);
      available().setAllowChanges(id, allowChanges);
      const verb = allowChanges ? "Allowed" : "Stopped";
      log({ action: "connection.changed", summary: `${verb} changes through ${connections!.get(id).name}` });

      // Switching off removed a browser sign-in: the tools cannot be read until the person makes another.
      if (before.auth === "oauth" && before.allowChanges && !allowChanges) {
        return Response.json({ connection: connections!.get(id) }, { headers });
      }

      // The server offers different tools once it is no longer asked to be read-only.
      return withTools(id);
    }

    if (action === "removeConnection") {
      const id = z.string().uuid().parse(params.id);
      const found = connections?.list().find((item) => item.id === id);

      if (!connections || !found) {
        throw new RequestError(404, "not_found", "Connection not found");
      }

      connections.remove(id);
      log({ action: "connection.removed", summary: `Removed the connection ${found.name}` });

      return new Response(null, { status: 204, headers });
    }

    if (action !== "getRepositoryConnections" && action !== "setRepositoryConnections") {
      return undefined;
    }

    const repository = repositories.find(repositoryInput.parse({ ...params, defaultBranch: "main" }));

    if (!repository || !connections) {
      throw new RequestError(404, "not_found", "Repository not found");
    }

    if (action === "setRepositoryConnections") {
      connections.setForRepository(repository.id, choiceInput.parse(await readJson(request, 1_000_000)).choices);
      const names = connections.forRepository(repository.id).map((item) => item.name);
      const label = `${repository.owner}/${repository.name}`;
      log({
        action: "repository.connections",
        summary: names.length ? `Switched on for ${label}: ${names.join(", ")}` : `No connections for ${label}`,
        repositoryId: repository.id,
      });
    }

    const ticked = new Map(connections.forRepository(repository.id).map((item) => [item.id, item]));

    return Response.json(
      {
        connections: connections.list().map((item) => {
          // What could be used here: a project that does not allow changes offers its reading tools only.
          const offered = usableTools({ ...item, allowed: item.tools.map((tool) => tool.name) });
          const chosen = ticked.get(item.id);
          const allowed = chosen ? [...usableTools(chosen)] : [];

          const readingOnly = item.supabase && !item.allowChanges;
          const tools = item.tools
            .filter((tool) => offered.has(tool.name))
            .map((tool) => (readingOnly ? { ...tool, readOnly: true } : tool));

          return { id: item.id, name: item.name, tools, allowed };
        }),
      },
      { headers },
    );
  };
}
