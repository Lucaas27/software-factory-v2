import { z } from "zod";
import { repositoryInput } from "../../repositories/model.ts";
import { connectionInput } from "../../storage/connections.ts";
import { RequestError, readJson } from "../http.ts";
import type { AdminAction, Context, Handler, Params } from "./types.ts";

const headers = { "cache-control": "no-store" };
const choiceInput = z.object({ connectionIds: z.array(z.string().uuid()).max(20) }).strict();

/** Connections to outside services: adding and removing them, switching them on per repository, and what jobs did. */
export function connectionHandlers(context: Context): Handler {
  const { jobs, repositories, connections, connectionsAllowed, log } = context;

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
      // Without sign-in anyone on the network could use it, and without its own user a job could read the token.
      if (!connections || !connectionsAllowed) {
        throw new RequestError(
          409,
          "connections_unavailable",
          "Connections need sign-in switched on and agents running as their own user",
        );
      }

      const added = connections.add(connectionInput.parse(await readJson(request, 16_384)));
      log({ action: "connection.added", summary: `Added the connection ${added.name}` });

      return Response.json({ connection: added }, { status: 201, headers });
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
      connections.setForRepository(repository.id, choiceInput.parse(await readJson(request, 4_096)).connectionIds);
      const names = connections.forRepository(repository.id).map((item) => item.name);
      const label = `${repository.owner}/${repository.name}`;
      log({
        action: "repository.connections",
        summary: names.length ? `Switched on for ${label}: ${names.join(", ")}` : `No connections for ${label}`,
        repositoryId: repository.id,
      });
    }

    const on = new Set(connections.forRepository(repository.id).map((item) => item.id));

    return Response.json(
      { connections: connections.list().map(({ id, name }) => ({ id, name, on: on.has(id) })) },
      { headers },
    );
  };
}
