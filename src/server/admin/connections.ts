import { z } from "zod";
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

/** Connections to outside services: adding and removing them, switching them on per repository, and what jobs did. */
export function connectionHandlers(context: Context): Handler {
  const { jobs, repositories, connections, connectionsAllowed, log } = context;

  // Reads what the server offers. The connection stays saved when that fails, and the person is told why.
  async function withTools(id: string, status = 200): Promise<Response> {
    const { name } = connections!.get(id);
    let warning: string | undefined;

    try {
      connections!.saveTools(id, await (context.listTools ?? listTools)(connections!.secret(name)!));
    } catch (error) {
      // Only these two sentences leave: an error from below may name an address or worse.
      warning = error instanceof Error && error.message === refusedSignIn ? refusedSignIn : "The server did not answer";
    }

    return Response.json({ connection: connections!.get(id), ...(warning ? { warning } : {}) }, { status, headers });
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
      return Response.json({ connections: connections?.list() ?? [] }, { headers });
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

        throw input.error;
      }

      const added = store.add(input.data);
      log({ action: "connection.added", summary: `Added the connection ${added.name}` });

      return withTools(added.id, 201);
    }

    if (action === "refreshConnectionTools") {
      return withTools(available().get(z.string().uuid().parse(params.id)).id);
    }

    if (action === "setConnection") {
      const id = z.string().uuid().parse(params.id);
      const { allowChanges } = changeInput.parse(await readJson(request, 1_024));
      available().setAllowChanges(id, allowChanges);
      const verb = allowChanges ? "Allowed" : "Stopped";
      log({ action: "connection.changed", summary: `${verb} changes through ${connections!.get(id).name}` });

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
